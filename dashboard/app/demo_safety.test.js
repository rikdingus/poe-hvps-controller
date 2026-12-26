import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Isolate this test from the real dashboard configuration and network.
const TMP = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-safety-'));
const safetyConfig = path.join(TMP, 'safety_limits.json');
const demoNodes = path.join(TMP, 'nodes.demo.json');
const productionNodes = path.join(TMP, 'nodes.json');

await fs.writeFile(safetyConfig, JSON.stringify({
    global_emergency_stop: false,
    default_limits: { max_hv_volts: 2500, max_poe_current_amps: 1.5 },
    channel_overrides: {}
}));
await fs.writeFile(demoNodes, JSON.stringify([
    { id: 7, name: 'HVPS-07', poe_port: 7 }
]));
await fs.writeFile(productionNodes, JSON.stringify([
    { id: 7, name: 'HVPS-07', poe_port: 99 }
]));

process.env.SAFETY_CONFIG = safetyConfig;
process.env.DEMO_MODE = 'true';
process.env.DEMO_NODES_CONFIG = demoNodes;
process.env.NODES_CONFIG = productionNodes;
// The guardian reads this once at import. Never let a failing test reach a real switch.
process.env.MIKROTIK_IP = '127.0.0.1';

const guardian = await import('./safety_guardian.js');
const { isDemoMode } = await import('./demo_mode.js');
const readConfig = async () => JSON.parse(await fs.readFile(safetyConfig, 'utf-8'));

test('DEMO_MODE isolates PoE writes and node configuration', async (t) => {
    const requests = [];
    const server = http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));

    process.env.POE_CONTROL_METHOD = 'swos-http';
    process.env.MIKROTIK_IP = `127.0.0.1:${server.address().port}`;

    await guardian.loadSafetyConfig(true);

    await guardian.setPoeState(7, 0);
    assert.equal(guardian.virtualPoePorts[7], 0);
    await guardian.setPoeState(7, 1);
    assert.equal(guardian.virtualPoePorts[7], 1);

    const shutdown = await guardian.emergencyShutdown(7, 'demo regression test');
    assert.equal(shutdown.ok, true);
    assert.equal(guardian.virtualPoePorts[7], 0);
    assert.deepEqual(requests, [], 'demo mode must not contact the switch');

    assert.equal(
        await guardian.getPoePortForNode(7),
        7,
        'demo mode must use DEMO_NODES_CONFIG, not production NODES_CONFIG'
    );

    process.env.DEMO_MODE = 'false';
    assert.equal(
        await guardian.getPoePortForNode(7),
        99,
        'production mode must keep using NODES_CONFIG'
    );
    process.env.DEMO_MODE = 'true';
});

test('DEMO_MODE isolates the default SNMP route too', async (t) => {
    const packets = [];
    t.mock.method(dgram.Socket.prototype, 'send', (...args) => {
        packets.push(args);
        const done = args.at(-1);
        if (typeof done === 'function') done(new Error('blocked by test'));
    });
    const previous = process.env.POE_CONTROL_METHOD;
    delete process.env.POE_CONTROL_METHOD;
    t.after(() => { process.env.POE_CONTROL_METHOD = previous; process.env.DEMO_MODE = 'true'; });

    await guardian.setPoeState(7, 0);
    await guardian.setPoeState(7, 1);
    assert.equal((await guardian.emergencyShutdown(7, 'demo regression test')).ok, true);
    assert.equal(packets.length, 0, 'demo mode must not send SNMP packets');

    // Proves that the check above can fail: production does send a packet.
    process.env.DEMO_MODE = 'false';
    await assert.rejects(guardian.setPoeState(7, 0));
    assert.ok(packets.length > 0, 'production mode must use SNMP by default');
});

test('DEMO_MODE never changes safety_limits.json', async (t) => {
    t.after(() => { process.env.DEMO_MODE = 'true'; });
    const limits = { default_limits: { max_hv_volts: 2900 }, channel_overrides: {} };
    const before = await fs.readFile(safetyConfig, 'utf-8');
    await guardian.loadSafetyConfig(true);

    await guardian.setSafetyLimits(limits);
    await guardian.setGlobalEmergencyStop(true, 'demo regression test');
    await guardian.loadSafetyConfig();
    assert.equal(guardian.getLimitsForNode('HVPS-07').max_hv_volts, 2900, 'the demo itself uses the new limit');
    assert.equal(guardian.isGlobalEmergencyStop(), true);
    assert.equal(await fs.readFile(safetyConfig, 'utf-8'), before);

    process.env.DEMO_MODE = 'false';
    await guardian.loadSafetyConfig(true);
    assert.equal(guardian.getLimitsForNode('HVPS-07').max_hv_volts, 2500, 'production still has the real limit');
    await guardian.setGlobalEmergencyStop(true, 'demo regression test');
    await guardian.setSafetyLimits(limits);
    assert.deepEqual(await readConfig(), { global_emergency_stop: true, ...limits }, 'production does save, and keeps the e-stop');
});

test('an e-stop during a limits save or reload is never lost', async (t) => {
    t.after(() => { process.env.DEMO_MODE = 'true'; });
    process.env.DEMO_MODE = 'false';
    const wait = (n) => n ? new Promise(resolve => setTimeout(resolve, n / 10)) : null;
    for (let i = 0; i < 40; i++) {
        await guardian.setGlobalEmergencyStop(false, 'race test');
        const limits = { default_limits: { max_hv_volts: 1000 + i }, channel_overrides: {} };
        const saving = guardian.setSafetyLimits(limits);
        const reload = guardian.loadSafetyConfig(true);
        await wait(i % 20);
        const stop = guardian.setGlobalEmergencyStop(true, 'race test');
        assert.equal(guardian.isGlobalEmergencyStop(), true, 'takes effect right away');
        await Promise.all([saving, reload, stop, guardian.loadSafetyConfig(true)]);
        assert.equal(guardian.isGlobalEmergencyStop(), true);
        assert.deepEqual(await readConfig(), { global_emergency_stop: true, ...limits });
    }
});

test('DEMO_MODE accepts only true or false', (t) => {
    t.after(() => { process.env.DEMO_MODE = 'true'; });
    const mode = (value) => { process.env.DEMO_MODE = value; return isDemoMode(); };
    for (const value of ['true', 'TRUE', ' True ']) assert.equal(mode(value), true, value);
    for (const value of ['false', 'FALSE', '']) assert.equal(mode(value), false, value);
    for (const value of ['1', '0', 'yes', 'ture']) assert.throws(() => mode(value), /Refusing to start/, value);
    delete process.env.DEMO_MODE;
    assert.equal(isDemoMode(), false);
});
