// Grab an Oracle Cloud "Always Free" Ampere server (VM.Standard.A1.Flex) as soon as Oracle has room.
// Runs in GitHub Actions (.github/workflows/oracle.yml): each run keeps trying for ~54 minutes, about every 2 minutes.
// Nothing secret is in this file: the account details come from the repository's encrypted secrets.
// When a server is created: it opens an issue here (GitHub emails the owner), reports to the site's admin page,
// and turns this workflow off.
// Since 2 Dec 2026 it also asks for one small Always Free AMD "Micro" server (VM.Standard.E2.1.Micro, 1 GB) for the
// background jobs. Micro servers are found far more often. Getting one does NOT stop the search for the Ampere server.
import { createHash, createSign } from 'node:crypto';

const env = (k) => { const v = process.env[k]; if (!v) throw new Error(`missing secret ${k}`); return v.trim(); };
const cfg = { tenancy: env('OCI_TENANCY'), user: env('OCI_USER'), fingerprint: env('OCI_FINGERPRINT'), region: env('OCI_REGION') };
const key = env('OCI_KEY').replace(/\\n/g, '\n');
const keyId = `${cfg.tenancy}/${cfg.user}/${cfg.fingerprint}`;
const CORE = `https://iaas.${cfg.region}.oraclecloud.com`;
const NAME = 'dexgrade-server';
const JOBS = 'dexgrade-jobs';
const MICRO = 'VM.Standard.E2.1.Micro';
const RUN_MS = 54 * 60_000;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, url, body) {
  const u = new URL(url);
  const date = new Date().toUTCString();
  const headers = { date, host: u.host };
  const sign = [`(request-target): ${method.toLowerCase()} ${u.pathname}${u.search}`, `date: ${date}`, `host: ${u.host}`];
  let names = '(request-target) date host';
  let data;
  if (body !== undefined) {
    data = JSON.stringify(body);
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(data));
    headers['x-content-sha256'] = createHash('sha256').update(data).digest('base64');
    sign.push(`x-content-sha256: ${headers['x-content-sha256']}`, 'content-type: application/json', `content-length: ${headers['content-length']}`);
    names += ' x-content-sha256 content-type content-length';
  }
  const signature = createSign('RSA-SHA256').update(sign.join('\n')).sign(key, 'base64');
  headers.authorization = `Signature version="1",keyId="${keyId}",algorithm="rsa-sha256",headers="${names}",signature="${signature}"`;
  try {
    const res = await fetch(url, { method, headers, body: data, signal: AbortSignal.timeout(60_000) });
    const text = await res.text().catch(() => '');
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  } catch (e) { return { status: 0, json: { code: 'NetworkError', message: `no connection (${e.cause?.code || e.name})` } }; }
}

async function publicIp(instanceId) {
  for (let i = 0; i < 40; i++) {
    const att = await call('GET', `${CORE}/20160918/vnicAttachments?compartmentId=${cfg.tenancy}&instanceId=${instanceId}`);
    const vnicId = (Array.isArray(att.json) ? att.json : []).find((a) => a.lifecycleState === 'ATTACHED')?.vnicId;
    if (vnicId) { const v = await call('GET', `${CORE}/20160918/vnics/${vnicId}`); if (v.json?.publicIp) return v.json.publicIp; }
    await sleep(15_000);
  }
  return null;
}

// The site's admin page (Admin → System → Hosting switch) shows what this run did.
async function report(status) {
  const url = process.env.STATUS_URL, k = process.env.STATUS_KEY;
  if (!url || !k) return;
  await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-oracle-key': k }, body: JSON.stringify({ ...status, ...(jobs ? { jobs } : {}), run: process.env.GITHUB_RUN_ID || null }), signal: AbortSignal.timeout(20_000) })
    .then((r) => log('reported to the admin page:', r.status)).catch((e) => log('could not report to the admin page:', e.message));
}

async function github(method, path, body) {
  const t = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!t || !repo) return null;
  return fetch(`https://api.github.com/repos/${repo}${path}`, { method, headers: { authorization: `Bearer ${t}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    .then((r) => r.ok ? r.json().catch(() => ({})) : null).catch(() => null);
}

async function done(server, created) {
  log(`SERVER: ${server.ip} (${server.ocpus} OCPU / ${server.mem} GB) ${server.id}`);
  await report({ state: 'ready', server, attempts, lastMsg: created ? 'server created' : 'server already exists' });
  if (created) await github('POST', '/issues', { title: `Oracle free server ready: ${server.ip}`, body: `Created ${server.at}\n\n- Public IP: **${server.ip}**\n- Size: ${server.ocpus} OCPU / ${server.mem} GB\n- Instance: \`${server.id}\`\n\nThe retry workflow has been turned off.` });
  await github('PUT', '/actions/workflows/oracle.yml/disable');
}

// ---- The small Micro server for the background jobs ----
let jobs = null; // { id, ip, ocpus, mem, at } once it exists
let microOn = true; // false when Oracle says this account can't have one (stop asking)
let microImage = null, microTries = 0;
async function findMicroImage() {
  // OCI_IMAGE is an Arm image for the Ampere server; a Micro server needs an x86 one. Newest Ubuntu that fits it.
  for (const q of ['operatingSystem=Canonical%20Ubuntu&operatingSystemVersion=24.04', 'operatingSystem=Canonical%20Ubuntu', 'operatingSystem=Oracle%20Linux']) {
    const r = await call('GET', `${CORE}/20160918/images?compartmentId=${cfg.tenancy}&${q}&shape=${MICRO}&sortBy=TIMECREATED&sortOrder=DESC&limit=10`);
    const img = (Array.isArray(r.json) ? r.json : []).find((i) => !/aarch64|gpu/i.test(i.displayName || ''));
    if (img) { log(`Micro image: ${img.displayName}`); return img.id; }
  }
  return null;
}
async function tryMicro(ad, subnetId, pub) {
  if (!microImage) microImage = await findMicroImage();
  if (!microImage) { log('no x86 image found for the Micro server: not asking for one'); microOn = false; return; }
  microTries++;
  const r = await call('POST', `${CORE}/20160918/instances`, {
    availabilityDomain: ad, compartmentId: cfg.tenancy, displayName: JOBS, shape: MICRO,
    // 50 GB boot disk: with the Ampere server's 100 GB that stays inside the free 200 GB.
    sourceDetails: { sourceType: 'image', imageId: microImage, bootVolumeSizeInGBs: 50 },
    createVnicDetails: { subnetId, assignPublicIp: true, displayName: JOBS },
    metadata: { ssh_authorized_keys: pub },
  });
  if (r.status === 200) {
    log('CREATED the Micro server for the jobs');
    const ip = await publicIp(r.json.id);
    jobs = { id: r.json.id, ip, ocpus: 0.125, mem: 1, at: new Date().toISOString() };
    log(`JOBS SERVER: ${ip} ${r.json.id}`);
    await report({ state: 'trying', attempts: 0, lastMsg: 'Micro server for the jobs created; still asking for the big server', note: true });
    await github('POST', '/issues', { title: `Oracle free Micro server (jobs) ready: ${ip}`, body: `Created ${jobs.at}\n\n- Public IP: **${ip}**\n- Size: Micro (1/8 OCPU / 1 GB), for the background jobs\n- Instance: \`${jobs.id}\`\n\nThe search for the big Ampere server keeps running.` });
    return;
  }
  const msg = typeof r.json === 'object' ? `${r.json.code}: ${r.json.message}` : String(r.json).slice(0, 200);
  if (/capacity/i.test(msg)) log(`Micro attempt ${microTries}: out of capacity`);
  else if (r.status === 429) log(`Micro attempt ${microTries}: Oracle says slow down`);
  else {
    log(`Micro attempt ${microTries} failed (${r.status}) ${msg}`);
    if (/LimitExceeded|NotAuthorized|InvalidParameter/i.test(msg) && microTries > 2) { log('Micro server: stopped asking (needs a change, not a retry)'); microOn = false; }
  }
}

let attempts = 0;
async function main() {
  const started = Date.now();
  const ad = env('OCI_AD'), subnetId = env('OCI_SUBNET'), imageId = env('OCI_IMAGE'), pub = env('SSH_PUB');

  // The Micro server from an earlier run?
  const jl = await call('GET', `${CORE}/20160918/instances?compartmentId=${cfg.tenancy}&displayName=${JOBS}`);
  const hj = (Array.isArray(jl.json) ? jl.json : []).find((i) => !['TERMINATED', 'TERMINATING'].includes(i.lifecycleState));
  if (hj) { jobs = { id: hj.id, ip: await publicIp(hj.id), ocpus: 0.125, mem: 1, at: hj.timeCreated }; log(`Micro server for the jobs already exists: ${jobs.ip}`); }

  // Already have one (a run before this one got it)? Then stop.
  const list = await call('GET', `${CORE}/20160918/instances?compartmentId=${cfg.tenancy}&displayName=${NAME}`);
  const have = (Array.isArray(list.json) ? list.json : []).find((i) => !['TERMINATED', 'TERMINATING'].includes(i.lifecycleState));
  if (have) {
    const ip = await publicIp(have.id);
    return done({ id: have.id, ip, ocpus: have.shapeConfig?.ocpus, mem: have.shapeConfig?.memoryInGBs, at: have.timeCreated }, false);
  }

  const sizes = [[2, 12], [1, 6]]; // the account's free maximum first, then the smallest
  let lastMsg = '', slot = 0;
  // Oracle allows about one create call every 2 minutes per account (a second one within that gets 429 "too many
  // requests": seen 2 Dec 2026 at 20 s and at 60 s apart). So until the Micro server exists, the slots take turns:
  // big server, Micro, big server, Micro … each ~2 minutes apart.
  const gap = () => sleep(115_000 + Math.random() * 10_000);
  while (Date.now() - started < RUN_MS) {
    if (!jobs && microOn && slot++ % 2 === 1) { await tryMicro(ad, subnetId, pub); await gap(); continue; }
    const [ocpus, mem] = sizes[attempts % sizes.length]; attempts++;
    const r = await call('POST', `${CORE}/20160918/instances`, {
      availabilityDomain: ad, compartmentId: cfg.tenancy, displayName: NAME, shape: 'VM.Standard.A1.Flex',
      shapeConfig: { ocpus, memoryInGBs: mem },
      sourceDetails: { sourceType: 'image', imageId, bootVolumeSizeInGBs: 100 },
      createVnicDetails: { subnetId, assignPublicIp: true, displayName: NAME },
      metadata: { ssh_authorized_keys: pub },
    });
    if (r.status === 200) {
      log(`CREATED with ${ocpus} OCPU / ${mem} GB`);
      const ip = await publicIp(r.json.id);
      return done({ id: r.json.id, ip, ocpus, mem, at: new Date().toISOString() }, true);
    }
    lastMsg = typeof r.json === 'object' ? `${r.json.code}: ${r.json.message}` : String(r.json).slice(0, 200);
    if (/capacity/i.test(lastMsg)) log(`attempt ${attempts} (${ocpus}/${mem}): out of capacity`);
    else if (r.status === 429) { log('Oracle says slow down: waiting 5 minutes'); await sleep(300_000); continue; }
    else {
      log(`attempt ${attempts} failed (${r.status}) ${lastMsg}`);
      if (/LimitExceeded|NotAuthorized|InvalidParameter|NotAuthenticated/i.test(lastMsg) && attempts > 4) {
        await report({ state: 'error', attempts, lastMsg: `stopped: ${lastMsg}` });
        throw new Error(`this needs a change, not a retry: ${lastMsg}`);
      }
    }
    // Oracle throttles create calls: one attempt about every 2 minutes (a little random so it never lines up).
    await gap();
  }
  await report({ state: 'trying', attempts, lastMsg: lastMsg || 'out of capacity' });
  // Start the next run now (it waits for this one to end): GitHub's schedule is unreliable and skipped hours
  // on 1 Dec 2026. The schedule in oracle.yml stays as a backup.
  const next = await github('POST', '/actions/workflows/oracle.yml/dispatches', { ref: 'main' });
  log(next ? 'next run started' : 'could not start the next run (the schedule will)');
}

main().catch((e) => { console.error('FAILED', e.message); process.exit(1); });
