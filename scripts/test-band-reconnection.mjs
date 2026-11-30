import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { shouldConnectBand } from '../src/main/services/pulse-core-policy.ts';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const flush = () => new Promise(resolve => setImmediate(resolve));
function compile(entry) {
  return buildSync({entryPoints:[entry],bundle:true,write:false,platform:'node',format:'cjs',external:['*'],define:{'import.meta.dirname':JSON.stringify(process.cwd()+'/dist-electron/main')}}).outputFiles[0].text;
}
const bridgeCode = compile('src/main/services/pulse-core-bridge.ts');

function fixture() {
  const ipc = new Map(), timeouts = new Map(), intervals = new Map();
  let timerId = 0, valid = true, startFailure = false, startGate = null;
  let now = Date.now();
  class Client extends EventEmitter {
    connected = false;
    calls = [];
    status = {connected:false,protocolState:'disconnected'};
    starts = 0;
    async start() { this.starts++; if(startGate) await startGate; if(startFailure) throw new Error('offline'); this.connected=true; }
    clearBandConnectionIntent() {}
    async call(method) {
      this.calls.push(method);
      if(method==='device.status') return this.status;
      if(method==='device.connect') this.status={connected:false,protocolState:'connecting'};
      if(method==='device.disconnect') this.status={connected:false,protocolState:'disconnected'};
      return {};
    }
  }
  const client = new Client();
  const module = {exports:{}};
  vm.runInNewContext(bridgeCode,{module,exports:module.exports,console,process,Buffer,
    Date: { now: () => now },
    setTimeout:(fn,delay)=>{const id=++timerId;timeouts.set(id,{fn,delay});return id;},clearTimeout:id=>timeouts.delete(id),
    setInterval:(fn,delay)=>{const id=++timerId;intervals.set(id,{fn,delay});return id;},clearInterval:id=>intervals.delete(id),
    require(name) {
      if(name==='electron') return {ipcMain:{handle:(name,callback)=>ipc.set(name,callback)}};
      if(name==='./device-config-service') return {deviceConfigService:{getDeviceConfigStatus:()=>({exists:valid,valid})}};
      if(name==='./fetch-bridge-direct') return {BAND_PACKAGE:'com.codeisland.band',DirectFetchBridge:class {running=false;start(){this.running=true;}stop(){this.running=false;}}};
      if(name==='./pulse-core-policy') return {shouldConnectBand};
      if(name==='./error-log') return {pushError(){},onErrorLog(){}};
      if(name.startsWith('./')) return {};
      return require(name);
    },
  });
  const bridge = new module.exports.PulseCoreBridge(client);
  bridge.attach(null);
  return {bridge,client,timeouts,intervals,invoke:name=>ipc.get(name)(),setValid:value=>{valid=value;},setStartFailure:value=>{startFailure=value;},setStartGate:value=>{startGate=value;},
    advanceTime(ms) { now += ms; },
    async runRetry(){const [id,timer]=timeouts.entries().next().value;timeouts.delete(id);timer.fn();await flush();return timer.delay;},
    async poll(){await [...intervals.values()][0].fn();await flush();},
  };
}

test('launch with saved configuration stays disconnected until the user connects', async () => {
  const f = fixture();
  await flush();
  assert.equal(f.client.starts, 0);
  assert.equal(f.client.calls.length, 0);
  assert.equal(f.timeouts.size, 0);
  assert.equal(f.invoke('pulse:core:get-state').connection.state, 'disconnected');
  const denied = await f.bridge.connectBand('reconnect');
  assert.equal(denied.ok, false);
  f.client.emit('device.state', {state: {protocolState: 'error'}});
  assert.equal(f.timeouts.size, 0);
  assert.equal(f.client.starts, 0);
  assert.doesNotMatch(fs.readFileSync('src/main/index.ts', 'utf8'), /coreBridge\.startAutoConnect\(/);
  f.bridge.detach();
});

test('manual requests require valid configuration and share one connect attempt', async () => {
  const f = fixture();
  f.setValid(false);
  assert.equal((await f.invoke('pulse:band:connect')).ok, false);
  assert.equal(f.client.starts, 0);
  f.setValid(true);
  await Promise.all([f.invoke('pulse:band:connect'), f.invoke('pulse:band:connect')]);
  assert.equal(f.client.starts, 1);
  assert.equal(f.client.calls.filter(method => method === 'device.connect').length, 1);
  await f.poll();
  assert.equal(f.timeouts.size, 0);
  assert.equal(f.invoke('pulse:core:get-state').connection.state, 'connecting');
  f.bridge.detach();
});

test('failed Bluetooth connection recovers with backoff and manual disconnect cancels retries', async () => {
  const f=fixture();await f.invoke('pulse:band:connect');await flush();
  f.client.status={connected:false,protocolState:'error'};
  f.client.emit('device.state',{state:{protocolState:'error'}});
  assert.equal(await f.runRetry(),5000);
  assert.equal(f.client.calls.filter(method=>method==='device.connect').length,2);
  f.client.status={connected:false,protocolState:'error'};
  f.client.emit('device.state',{state:{protocolState:'error'}});
  assert.equal([...f.timeouts.values()][0].delay,10000);
  await f.invoke('pulse:band:disconnect');await f.poll();
  assert.equal(f.timeouts.size,0);
  assert.equal(f.client.calls.filter(method=>method==='device.connect').length,2);
  f.bridge.detach();
});

test('daemon startup failures retry up to a sixty-second interval and detach cancels recovery', async () => {
  const f=fixture();f.setStartFailure(true);await f.invoke('pulse:band:connect');await flush();
  const delays=[];
  for(let i=0;i<6;i++) delays.push(await f.runRetry());
  assert.deepEqual(delays,[5000,10000,20000,40000,60000,60000]);
  f.bridge.detach();assert.equal(f.timeouts.size,0);
});

test('quitting during daemon startup prevents late connection and polling', async () => {
  const f=fixture();let release;f.setStartGate(new Promise(resolve=>{release=resolve;}));
  const pending = f.invoke('pulse:band:connect');f.bridge.detach();release();await pending;await flush();
  assert.equal(f.client.calls.filter(method=>method==='device.connect').length,0);
  assert.equal(f.intervals.size,0);assert.equal(f.timeouts.size,0);
});

test('quota fetch failures retry within sixty seconds and resume live data after recovery', async () => {
  let now=1000000, offline=true;
  class Clock extends Date {static now(){return now;}}
  const module={exports:{}};
  vm.runInNewContext(compile('src/main/services/quota-collector.ts'),{module,exports:module.exports,Date:Clock,process,
    require(name){
      if(name==='node:fs') return {existsSync:()=>false};
      if(name==='./codex-daily-usage') return {CodexDailyUsage:class {getSnapshot(){return null;}}};
      if(name==='./error-log') return {pushError(){}};
      if(name==='./codex-rate-limits') return {};
      return require(name);
    },
  });
  const collector=new module.exports.QuotaCollector(async()=>{if(offline) throw new Error('offline');return {primary:{pct:25,resetMs:now+3600000},secondary:{pct:40,resetMs:now+86400000}};});
  for(let i=0;i<7;i++) {
    collector.getQuotas();await flush();
    const next=collector.getQuotaMeta().nextTry.codex;
    assert.ok(next-now>0&&next-now<=60000);now=next;
  }
  offline=false;collector.getQuotas();await flush();
  assert.equal(collector.getQuotaMeta().nextTry.codex,0);
  assert.equal(collector.getQuotas().codex.pct5h,25);
  assert.equal(collector.getQuotas().codex.authoritative,true);
});

test('fresh Codex log quota remains usable while RPC fails, without refreshing old timestamps', async () => {
  let now=1_000_000;
  let timestamp=now-1000;
  let limitId='codex';
  class Clock extends Date {static now(){return now;}}
  const module={exports:{}};
  vm.runInNewContext(compile('src/main/services/quota-collector.ts'),{module,exports:module.exports,Date:Clock,process,
    require(name){
      if(name==='node:fs') return {
        existsSync:()=>true,
        readdirSync:()=>[{name:'rollout-quota.jsonl',isDirectory:()=>false}],
        statSync:()=>({mtimeMs:now}),
        readFileSync:()=>JSON.stringify({timestamp:new Date(timestamp).toISOString(),payload:{rate_limits:{limit_id:limitId,primary:{used_percent:2,window_minutes:300,resets_at:10000},secondary:{used_percent:22,window_minutes:10080,resets_at:20000}}}}),
      };
      if(name==='./codex-daily-usage') return {CodexDailyUsage:class {getSnapshot(){return null;}}};
      if(name==='./error-log') return {pushError(){}};
      if(name==='./codex-rate-limits') return {};
      return require(name);
    },
  });
  const make=()=>new module.exports.QuotaCollector(async()=>{throw new Error('offline');});
  const collector=make();
  let quota=collector.getQuotas().codex;
  assert.equal(quota.pct5h,2);
  assert.equal(quota.pct7d,22);
  assert.equal(quota.authoritative,true);
  assert.equal(quota.sampledAt,timestamp);
  now+=300001;
  quota=collector.getQuotas().codex;
  assert.equal(quota.authoritative,false);
  assert.equal(quota.pct5h,null);
  timestamp=now;limitId='other';
  assert.equal(make().getQuotas().codex.authoritative,false);
  limitId='codex';timestamp=now+61000;
  assert.equal(make().getQuotas().codex.authoritative,false);
  await flush();
});

test('Bluetooth message send failures are contained while the next handshake can recover', async () => {
  const module={exports:{}}, errors=[];
  vm.runInNewContext(compile('src/main/services/fetch-bridge-direct.ts'),{module,exports:module.exports,Buffer,Date,
    require(name){if(name==='./error-log') return {pushError:(...args)=>errors.push(args)};return {};},
  });
  const client=new EventEmitter();client.connected=true;
  let failing=true, sent=0;
  client.call=async()=>{if(failing) throw new Error('disconnected');sent++;};
  const bridge=new module.exports.DirectFetchBridge(client,{onResponse(){}});
  bridge.start();
  const packet={packageName:'com.codeisland.band',payload:Array.from(Buffer.from(JSON.stringify({tag:'__hs__',count:0})))};
  client.emit('device.interconnect',packet);await flush();
  assert.ok(errors.some(entry=>entry[1].includes('等待链路恢复')));
  failing=false;client.emit('device.interconnect',packet);await flush();assert.equal(sent,1);
  bridge.stop();
});

test('opens Nexo once per manual connection session, even after a long Bluetooth or daemon outage', async () => {
  const f = fixture();
  await f.bridge.connectBand('manual-connect');
  assert.equal(f.client.calls.filter(m => m === 'device.app.launch').length, 0);
  f.client.status = { connected: true, protocolState: 'ready' };
  f.client.emit('device.state', { state: { protocolState: 'ready' } });
  await flush();
  f.client.emit('device.state', { state: { protocolState: 'ready' } });
  await f.poll();
  assert.equal(f.client.calls.filter(m => m === 'device.app.launch').length, 1);
  f.client.emit('device.state', { state: { protocolState: 'disconnected' } });
  f.client.emit('device.state', { state: { protocolState: 'ready' } });
  await flush();
  assert.equal(f.client.calls.filter(m => m === 'device.app.launch').length, 1);
  f.advanceTime(600_000);
  f.client.emit('device.state', { state: { protocolState: 'disconnected' } });
  f.client.emit('disconnected');
  f.client.emit('connected');
  f.client.emit('device.state', { state: { protocolState: 'ready' } });
  await flush();
  assert.equal(f.client.calls.filter(m => m === 'device.app.launch').length, 1);

  await f.invoke('pulse:band:disconnect');
  await f.invoke('pulse:band:connect');
  f.client.status = { connected: true, protocolState: 'ready' };
  f.client.emit('device.state', { state: { protocolState: 'ready' } });
  await flush();
  assert.equal(f.client.calls.filter(m => m === 'device.app.launch').length, 2);
  f.bridge.detach();
});

test('an already authenticated device opens Nexo without requiring a new Bluetooth connection', async () => {
  const f = fixture();
  f.client.emit('device.state', { state: { protocolState: 'ready' } });
  await flush();
  assert.equal(f.client.calls.filter(method => method === 'device.app.launch').length, 1);
  assert.equal(f.client.calls.filter(method => method === 'device.connect').length, 0);
  f.client.emit('device.state', { state: { protocolState: 'ready' } });
  await flush();
  assert.equal(f.client.calls.filter(method => method === 'device.app.launch').length, 1);
  f.bridge.detach();
});

test('a failed first launch can retry after recovery without reopening a running app', async () => {
  const f = fixture();
  await f.invoke('pulse:band:connect');
  const call = f.client.call.bind(f.client);
  const launchCount = () => f.client.calls.filter(method => method === 'device.app.launch').length;
  f.client.call = async (method, ...args) => {
    const result = await call(method, ...args);
    if (method === 'device.app.launch' && launchCount() === 1) throw new Error('Bluetooth disconnected');
    return result;
  };
  const emit = async (protocolState) => {
    f.client.status = { connected: protocolState === 'ready', protocolState };
    f.client.emit('device.state', { state: { protocolState } });
    await flush();
  };

  await emit('ready');
  await emit('disconnected');
  await emit('ready');
  assert.equal(launchCount(), 1);

  f.advanceTime(120_000);
  await f.poll();
  assert.equal(launchCount(), 2);

  await emit('disconnected');
  f.advanceTime(120_000);
  await emit('ready');
  assert.equal(launchCount(), 2);
  f.bridge.detach();
});
