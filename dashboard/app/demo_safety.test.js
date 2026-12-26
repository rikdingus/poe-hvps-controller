import { test } from 'node:test';
import assert from 'node:assert/strict';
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

const guardian = await import('./safety_guardian.js');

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
