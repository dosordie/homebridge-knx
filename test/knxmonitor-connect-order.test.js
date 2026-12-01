'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');

const source = readFileSync(require.resolve('../lib/knxmonitor'), 'utf8');
const loadMonitor = compileFunction(source, ['require', 'module']);

function createMonitor() {
    const connection = new EventEmitter();
    connection.Connect = () => connection.emit('connected');

    class Datapoint extends EventEmitter {
        constructor({ ga }) {
            super();
            this.ga = ga;
        }

        bind(conn) {
            conn.on(this.ga, (...args) => this.emit('event', ...args));
        }
    }

    const knx = {
        Datapoint,
        Connection(options) {
            connection.on('connected', options.handlers.connected);
            if (!options.manualConnect) {
                setImmediate(connection.Connect);
            }
            return connection;
        }
    };

    const monitorModule = { exports: {} };
    loadMonitor(name => {
        if (name === 'knx') return knx;
        if (name === 'eibd') return {};
        throw new Error(`Unexpected dependency: ${name}`);
    }, monitorModule);
    const monitor = monitorModule.exports;
    monitor.setGlobs({ knxconnection: 'knxjs', debug() {} });
    return { monitor, connection };
}

test('forwards updates for datapoints registered before and after the monitor connects', async () => {
    const { monitor, connection } = createMonitor();
    const updates = [];
    const record = (...args) => updates.push(args);

    monitor.registerGA('1/2/119', 'DPT5.001', record);
    const connected = new Promise(resolve => connection.once('connected', resolve));
    monitor.startMonitor();
    await connected;
    monitor.registerGA('1/2/120', 'DPT5.001', record);

    connection.emit('1/2/119', 'GroupValue_Write', 30, '1.0.100');
    connection.emit('1/2/120', 'GroupValue_Response', 17, '1.2.31');
    assert.deepEqual(updates, [
        [30, '1.0.100', '1/2/119', { event: 'GroupValue_Write' }],
        [17, '1.2.31', '1/2/120', { event: 'GroupValue_Response' }]
    ]);
});

test('does not bind the same datapoints again when the connection reconnects', async () => {
    const { monitor, connection } = createMonitor();
    monitor.registerGA('1/2/119', 'DPT5.001', () => {});
    const connected = new Promise(resolve => connection.once('connected', resolve));
    monitor.startMonitor();
    await connected;
    monitor.registerGA('1/2/120', 'DPT5.001', () => {});

    connection.emit('connected');

    assert.equal(connection.listenerCount('1/2/119'), 1);
    assert.equal(connection.listenerCount('1/2/120'), 1);
});
