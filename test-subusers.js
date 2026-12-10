'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}
function wait(ms) { return new Promise(r => setTimeout(r, ms)); }
async function waitFor(fn, timeout = 8000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await wait(100);
  }
  throw last || new Error('timeout');
}
function json(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, extra || {}));
  res.end(body);
}

(async () => {
  const upstreamPort = await freePort();
  const proxyPort = await freePort();
  const upstreamCalls = [];
  const sharedUserData = { Played: true, PlaybackPositionTicks: 90000000, PlayCount: 7, IsFavorite: true, PlayedPercentage: 90 };
  const item = {
    Id: 'e1', Name: '测试影片', Type: 'Movie', RunTimeTicks: 100000000,
    SeriesId: 's1', SeriesName: '测试剧', ParentIndexNumber: 1, IndexNumber: 2,
    UserData: Object.assign({}, sharedUserData), ImageTags: { Primary: 'tag' },
  };
  const upstream = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname.replace(/^\/emby(?=\/|$)/i, '') || '/';
    upstreamCalls.push({ method: req.method, path: p, query: u.search, token: req.headers['x-emby-token'] || '' });
    if (p === '/Users/AuthenticateByName' && req.method === 'POST') {
      return json(res, 200, { AccessToken: 'real_admin_token', ServerId: 'srv', User: { Id: 'u1', Name: 'upstream', Policy: { IsAdministrator: true } } });
    }
    if (p === '/Users' && req.method === 'GET') return json(res, 200, [{ Id: 'u1', Name: 'upstream' }]);
    if (p === '/Users/u1/Items/Resume') return json(res, 200, { Items: [item], TotalRecordCount: 1 });
    if (p === '/Users/u1/Items' && req.method === 'GET') {
      if ((u.searchParams.get('Filters') || '').toLowerCase().includes('isplayed')) {
        return json(res, 200, { Items: [item], TotalRecordCount: 1 });
      }
      return json(res, 200, { Items: [item], TotalRecordCount: 1 });
    }
    if (p === '/Users/u1/Items/e1' && req.method === 'GET') return json(res, 200, item);
    if (p === '/Items/e1/PlaybackInfo' && req.method === 'POST') {
      return json(res, 200, { MediaSources: [{ Id: 'ms1', RunTimeTicks: 100000000, Type: 'Movie', SeriesId: 's1', SeriesName: '测试剧' }] });
    }
    if (/^\/Sessions\/Playing(\/(Progress|Stopped))?$/.test(p) && req.method === 'POST') return json(res, 200, {});
    if (/^\/Users\/u1\/PlayedItems\/e1$/.test(p) && (req.method === 'POST' || req.method === 'DELETE')) return json(res, 200, { Played: true });
    if (p === '/System/Configuration') return json(res, 200, { dangerous: true });
    return json(res, 404, { error: 'not found', path: p });
  });
  await new Promise(r => upstream.listen(upstreamPort, '127.0.0.1', r));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'emby-vps-subuser-test-'));
  for (const name of ['server.js', 'panel.html', 'updater.js', 'tg-persona.js']) {
    const src = path.join(__dirname, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmp, name));
  }
  fs.writeFileSync(path.join(tmp, 'VERSION'), '2.3.3\n');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: tmp, env: Object.assign({}, process.env, { PORT: String(proxyPort) }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  const base = `http://127.0.0.1:${proxyPort}`;
  const adminHeaders = { 'Content-Type': 'application/json', Cookie: 'admin_token=changeme_please' };
  const api = async (p, opts = {}) => {
    const r = await fetch(base + p, Object.assign({ headers: adminHeaders }, opts));
    const data = await r.json().catch(() => null);
    return { status: r.status, data };
  };
  try {
    await waitFor(() => logs.includes('已启动'));
    const target = `http://127.0.0.1:${upstreamPort}`;
    let r = await api('/api/routes', {
      method: 'POST', body: JSON.stringify({
        prefix: 'n1', target, mode: 'off', remark: '测试节点',
        nodeUser: 'admin', nodePass: 'secret', cache_img: false, relay_media: 'off',
      }),
    });
    if (r.status !== 200) throw new Error('add route failed ' + JSON.stringify(r));
    // 节点配置的真实上游账号仍应能直接登录（便于管理员排障）
    const adminLogin = await fetch(base + '/n1/Users/AuthenticateByName', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Username: 'admin', Pw: 'secret' }),
    });
    const adminLoginJson = await adminLogin.json();
    if (adminLogin.status !== 200 || adminLoginJson.AccessToken !== 'real_admin_token') {
      throw new Error('admin direct login broken ' + JSON.stringify(adminLoginJson));
    }
    r = await api('/api/routes');
    if (r.data.routes[0].nodeUser !== 'admin' || r.data.routes[0].nodePass !== 'secret') throw new Error('admin route credentials missing');
    r = await api('/api/subusers', {
      method: 'POST', body: JSON.stringify({ action: 'add', username: 'alice', name: 'Alice', password: 'pass1234', prefixes: ['n1'] }),
    });
    if (r.status !== 200 || r.data.created.length !== 1) throw new Error('add subuser failed ' + JSON.stringify(r));

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'config.json'), 'utf8'));
    if (!cfg.subUsers[0].hash || cfg.subUsers[0].hash === 'pass1234') throw new Error('password not hashed');

    const login = async (password) => {
      const rr = await fetch(base + '/n1/Users/AuthenticateByName', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ Username: 'alice', Pw: password }),
      });
      return { status: rr.status, data: await rr.json().catch(() => null) };
    };
    let lg = await login('wrong-pass');
    if (lg.status !== 401) throw new Error('wrong password should 401, got ' + lg.status);
    lg = await login('pass1234');
    if (lg.status !== 200 || !lg.data.AccessToken || !lg.data.AccessToken.startsWith('vsub_')) throw new Error('subuser login failed ' + JSON.stringify(lg));
    if (lg.data.User.Name !== 'Alice' || lg.data.User.Policy.IsAdministrator !== false) throw new Error('login user rewrite failed ' + JSON.stringify(lg.data.User));
    const vtoken = lg.data.AccessToken;
    const emby = async (p, opts = {}) => {
      const headers = Object.assign({ 'X-Emby-Token': vtoken, 'Content-Type': 'application/json' }, opts.headers || {});
      const rr = await fetch(base + '/n1' + p, Object.assign({}, opts, { headers }));
      const text = await rr.text();
      let data = null; try { data = JSON.parse(text); } catch (_) {}
      return { status: rr.status, data, text, headers: rr.headers };
    };

    // 共享账号的进度必须被清空
    let one = await emby('/Users/u1/Items/e1');
    if (one.status !== 200 || one.data.UserData.PlaybackPositionTicks !== 0 || one.data.UserData.Played !== false || one.data.UserData.PlayCount !== 0) {
      throw new Error('shared progress leaked: ' + JSON.stringify(one.data.UserData));
    }

    // 播放开始 + 进度上报
    let pi = await emby('/Items/e1/PlaybackInfo', { method: 'POST', body: '{}' });
    if (pi.status !== 200) throw new Error('playbackinfo failed ' + pi.status);
    let prog = await emby('/Sessions/Playing/Progress', {
      method: 'POST', body: JSON.stringify({
        ItemId: 'e1', PositionTicks: 50000000, RunTimeTicks: 100000000,
        NowPlayingItem: { Id: 'e1', Name: '测试影片', Type: 'Movie', SeriesId: 's1', SeriesName: '测试剧', ParentIndexNumber: 1, IndexNumber: 2 },
      }),
    });
    if (prog.status !== 200) throw new Error('progress failed ' + prog.status);
    one = await emby('/Users/u1/Items/e1');
    if (one.data.UserData.PlaybackPositionTicks !== 50000000 || one.data.UserData.Played !== false || one.data.UserData.PlayedPercentage !== 50) {
      throw new Error('overlay progress wrong: ' + JSON.stringify(one.data.UserData));
    }

    // 第二个子用户不能看到 Alice 的进度，也不能看到共享账号的进度
    let r2 = await api('/api/subusers', {
      method: 'POST', body: JSON.stringify({ action: 'add', username: 'bob', name: 'Bob', password: 'bobpass', prefixes: ['n1'] }),
    });
    if (r2.status !== 200) throw new Error('add bob failed ' + JSON.stringify(r2));
    let bl = await fetch(base + '/n1/Users/AuthenticateByName', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Username: 'bob', Pw: 'bobpass' }),
    });
    const bj = await bl.json();
    if (bl.status !== 200 || !bj.AccessToken) throw new Error('bob login failed');
    const btoken = bj.AccessToken;
    const be = async (p, opts = {}) => {
      const headers = Object.assign({ 'X-Emby-Token': btoken, 'Content-Type': 'application/json' }, opts.headers || {});
      const rr = await fetch(base + '/n1' + p, Object.assign({}, opts, { headers }));
      const text = await rr.text(); let data = null; try { data = JSON.parse(text); } catch (_) {}
      return { status: rr.status, data, text };
    };
    let bone = await be('/Users/u1/Items/e1');
    if (bone.data.UserData.PlaybackPositionTicks !== 0 || bone.data.UserData.Played !== false) throw new Error('bob saw alice/shared progress');
    const bresume = await be('/Users/u1/Items/Resume?Limit=10');
    if (bresume.data.Items.length !== 0) throw new Error('bob resume should be empty: ' + JSON.stringify(bresume.data));
    await be('/Sessions/Playing/Progress', {
      method: 'POST', body: JSON.stringify({
        ItemId: 'e1', PositionTicks: 20000000, RunTimeTicks: 100000000,
        NowPlayingItem: { Id: 'e1', Name: '测试影片', Type: 'Movie' },
      }),
    });
    one = await emby('/Users/u1/Items/e1');
    if (one.data.UserData.PlaybackPositionTicks !== 50000000) throw new Error('bob progress overwrote alice');
    bone = await be('/Users/u1/Items/e1');
    if (bone.data.UserData.PlaybackPositionTicks !== 20000000) throw new Error('alice progress leaked to bob');

    // Resume 必须由本地重建，且不能调用上游 Resume
    const beforeResumeCalls = upstreamCalls.filter(c => c.path === '/Users/u1/Items/Resume').length;
    const resume = await emby('/Users/u1/Items/Resume?Limit=10');
    const afterResumeCalls = upstreamCalls.filter(c => c.path === '/Users/u1/Items/Resume').length;
    if (resume.status !== 200 || resume.data.Items.length !== 1 || resume.data.Items[0].UserData.PlaybackPositionTicks !== 50000000) {
      throw new Error('resume virtual list wrong: ' + JSON.stringify(resume.data));
    }
    if (afterResumeCalls !== beforeResumeCalls) throw new Error('upstream resume should not be called');

    // 标记已看 → 进度归零、已看 true
    const played = await emby('/Users/u1/PlayedItems/e1', { method: 'POST', body: '{}' });
    if (played.status !== 200 || played.data.Played !== true) throw new Error('played action failed ' + JSON.stringify(played));
    one = await emby('/Users/u1/Items/e1');
    if (one.data.UserData.Played !== true || one.data.UserData.PlaybackPositionTicks !== 0 || one.data.UserData.PlayedPercentage !== 100) {
      throw new Error('played overlay wrong: ' + JSON.stringify(one.data.UserData));
    }
    const playedList = await emby('/Users/u1/Items?Filters=IsPlayed&Limit=10');
    if (playedList.status !== 200 || playedList.data.Items.length !== 1 || playedList.data.Items[0].Id !== 'e1') {
      throw new Error('played virtual list wrong: ' + JSON.stringify(playedList.data));
    }

    // 子用户不能碰系统配置、用户列表与会话列表
    const beforeForbidden = upstreamCalls.length;
    const forbidden = await emby('/System/Configuration');
    if (forbidden.status !== 403) throw new Error('system config should 403, got ' + forbidden.status);
    const usersList = await emby('/Users');
    if (usersList.status !== 403) throw new Error('/Users should 403, got ' + usersList.status);
    const sessionsList = await emby('/Sessions');
    if (sessionsList.status !== 403) throw new Error('/Sessions should 403, got ' + sessionsList.status);
    if (upstreamCalls.length !== beforeForbidden) throw new Error('forbidden request should not reach upstream');

    // 删除节点要回收绑定子用户，避免孤儿账号
    r = await api('/api/routes', {
      method: 'POST', body: JSON.stringify({ prefix: 'n2', target, mode: 'off', nodeUser: 'admin2', nodePass: 'secret2' }),
    });
    if (r.status !== 200) throw new Error('add n2 failed');
    r = await api('/api/subusers', {
      method: 'POST', body: JSON.stringify({ action: 'add', username: 'carol', password: 'carolpass', prefixes: ['n2'] }),
    });
    if (r.status !== 200) throw new Error('add carol failed ' + JSON.stringify(r));
    r = await api('/api/routes?prefix=n2', { method: 'DELETE' });
    if (r.status !== 200 || r.data.removedSubUsers !== 1) throw new Error('delete node cleanup failed ' + JSON.stringify(r));
    r = await api('/api/subusers');
    if (r.data.subUsers.some(u => u.prefix === 'n2')) throw new Error('orphan subuser left after node delete');

    // 订阅者不能看节点凭据，也不能导出
    await api('/api/subscribers', { method: 'POST', body: JSON.stringify({ action: 'add', password: 'subpass' }) });
    const subHeaders = { Cookie: 'admin_token=subpass' };
    let sr = await fetch(base + '/api/routes', { headers: subHeaders });
    let sj = await sr.json();
    if (JSON.stringify(sj).includes('secret') || sj.routes[0].nodeUser || sj.routes[0].nodePass) throw new Error('subscriber leaked node credentials: ' + JSON.stringify(sj));
    sr = await fetch(base + '/api/routes/export', { headers: subHeaders });
    if (sr.status !== 403) throw new Error('subscriber export should 403, got ' + sr.status);

    // 持久化
    await wait(900);
    const sw = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'subwatch.json'), 'utf8'));
    if (!sw.some(x => x.itemId === 'e1' && x.played === true)) throw new Error('subwatch not persisted: ' + JSON.stringify(sw));

    console.log(JSON.stringify({ ok: true, upstreamCalls: upstreamCalls.length, subwatch: sw.length }));
  } catch (e) {
    console.error('TEST FAILED:', e.stack || e.message);
    console.error('--- server logs ---\n' + logs);
    process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    upstream.close();
    await wait(300);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
