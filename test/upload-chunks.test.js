/* Chunked uploads must store every byte, also when the disk is slower than the
   network. Boots the real server on a scratch vault with a few ms added to each
   file write, uploads files in parallel chunks, and compares what comes back.
   Run: node test/upload-chunks.test.js   (about 10 seconds) */
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-upload-'));
const PORT = 20000 + Math.floor(Math.random() * 20000), BASE = `http://127.0.0.1:${PORT}`;
const slow = path.join(dir, 'slow.js');
fs.writeFileSync(slow, `const fs=require('fs');for(const k of ['write','writev']){const o=fs[k];fs[k]=(...a)=>{setTimeout(()=>o.apply(fs,a),3)}}`);
const srv = spawn(process.execPath, ['--require', slow, path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, SIMPLEX_VAULT_DIR: path.join(dir, 'vault'), PORT: String(PORT), SX_RESTART_SCHEDULE_OFF: '1' }, stdio: 'ignore',
});
let exited = false; srv.on('exit', () => { exited = true; });

let pass = 0, fail = 0, cookie = '';
const ok = (name, cond, extra) => { if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); } };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const call = (method, p, body, type) => fetch(BASE + p, { method, body, headers: { cookie, ...(type ? { 'content-type': type } : {}) }, signal: AbortSignal.timeout(20000) });
const json = (method, p, o) => call(method, p, JSON.stringify(o || {}), 'application/json');

(async () => {
  for (let i = 0; ; i++) {
    try { await fetch(BASE + '/api/health'); break; } catch (e) { if (i > 100 || exited) throw new Error('server did not start'); await new Promise(r => setTimeout(r, 200)); }
  }
  const login = await json('POST', '/api/login', { username: 'admin', password: '1234' });
  cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  await json('POST', '/api/tos/accept');

  const upload = async (size, chunk) => {
    const data = crypto.randomBytes(size);
    const init = await (await json('POST', '/api/uploads/init', { name: 'a.bin', size, type: 'document' })).json();
    const offs = []; for (let o = 0; o < size; o += chunk) offs.push(o);
    const puts = await Promise.all(offs.map(async o => {
      const part = data.subarray(o, o + chunk);
      const r = await (await call('PUT', `/api/uploads/${init.uploadId}?offset=${o}`, part, 'application/octet-stream')).json();
      return r.written === part.length;
    }));
    const done = await json('POST', `/api/uploads/${init.uploadId}/complete`);
    if (done.status !== 200) return { short: puts.filter(x => !x).length, same: false, status: done.status };
    const back = Buffer.from(await (await call('GET', `/api/files/${(await done.json()).id}/raw`)).arrayBuffer());
    return { short: puts.filter(x => !x).length, same: sha(back) === sha(data), status: 200 };
  };
  for (const [name, size, chunk] of [['tiny, one piece', 100, 1e6], ['74 KB, one chunk', 74706, 1e6], ['860 KB, one chunk', 860000, 1e6], ['24 MB, 8 parallel chunks', 24e6, 3e6]]) {
    let bad = null;
    for (let i = 0; i < 4 && !bad; i++) { const r = await upload(size, chunk); if (r.short || !r.same) bad = r; }
    ok(name + ' (4 rounds)', !bad, JSON.stringify(bad));
  }
  const small = crypto.randomBytes(5e6), form = new FormData();
  form.append('type', 'document'); form.append('file', new Blob([small]), 'c.bin');
  const row = await (await call('POST', '/api/files', form)).json();
  ok('5 MB single request', row.size === small.length && sha(Buffer.from(await (await call('GET', `/api/files/${row.id}/raw`)).arrayBuffer())) === sha(small));
  const init = await (await json('POST', '/api/uploads/init', { name: 'b.bin', size: 10, type: 'document' })).json();
  ok('a chunk past the declared size is refused', (await call('PUT', `/api/uploads/${init.uploadId}?offset=5`, Buffer.alloc(10), 'application/octet-stream')).status === 400);
  ok('server still running', !exited);
})().catch(e => { fail++; console.log('  FAIL ' + e.message); }).finally(() => {
  srv.once('exit', () => { fs.rmSync(dir, { recursive: true, force: true }); console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); });
  if (exited) srv.emit('exit'); else srv.kill();
});
