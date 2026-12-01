'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const access = require('../lib/knxaccess');
const knx = require('knx');
const knxd = require('eibd');

function fixture(t, backend, callback) {
    const writes = [], logs = [], completions = [], connections = [];
    const globs = {
        knxconnection: backend, knxd_ip: '127.0.0.1', knxd_port: 6720,
        debug: message => logs.push(message), errorlog: message => logs.push(message), log: message => logs.push(message),
    };
    access.setGlobs(globs);
    // Exercise the transport directly, bypassing customServiceAPI entirely.
    const done = callback === null ? undefined : callback || (error => completions.push(error));
    let handlers, socket, open, send;
    t.mock.method(knx, 'Connection', options => {
        assert.equal(backend, 'knxjs');
        handlers = options.handlers;
        const udp = new EventEmitter();
        udp.close = t.mock.fn();
        connections.push({ handlers, udp });
        return {
            socket: udp,
            write(address, value, dpt, ack) { writes.push({ address, value, dpt, ack }); send = ack; }
        };
    });
    t.mock.method(knxd, 'Connection', function () {
        assert.equal(backend, 'knxd');
        this.socketRemote = (options, ack) => { socket = ack; };
        this.openTGroup = (address, mode, ack) => { open = ack; };
        this.sendAPDU = (message, ack) => { writes.push(message); send = ack; };
    });
    access.knxwrite(done, '3/0/6', 'DPT5.001', backend === 'knxjs' ? 40 : 102);
    return {
        writes, logs, completions, connections,
        write: (address, value, cb) => access.knxwrite(cb, address, 'DPT5.001', value),
        connect() {
            if (backend === 'knxjs') handlers.connected();
            else { socket(); if (open) open(); }
        },
        ack(error) { send(error); },
        connectionError(error) {
            if (backend === 'knxjs') handlers.error(error);
            else socket(error);
        },
        socketSuccess() { socket(); },
        openResult(error) { open(error); },
    };
}

for (const backend of ['knxjs', 'knxd']) {
    test(`${backend}: successful ack then connection errors completes direct callback successfully once`, t => {
        const f = fixture(t, backend);
        f.connect();
        f.ack();
        f.connectionError(new Error('late connection error'));
        f.connectionError(new Error('another connection error'));
        f.ack(new Error('late acknowledgement'));
        assert.deepEqual(f.completions, [undefined]);
    });

    test(`${backend}: connection error then late write ack reports only the first error`, t => {
        const f = fixture(t, backend);
        f.connect();
        const error = new Error('connection failed');
        f.connectionError(error);
        f.ack();
        f.ack(new Error('late write failure'));
        assert.deepEqual(f.completions, [error]);
    });

    test(`${backend}: repeated connection errors complete only once before any write`, t => {
        const f = fixture(t, backend);
        const error = new Error('offline');
        f.connectionError(error);
        f.connectionError(new Error('still offline'));
        assert.deepEqual(f.completions, [error]);
        assert.equal(f.writes.length, 0);
    });

    test(`${backend}: failed write ack then more errors completes only once`, t => {
        const f = fixture(t, backend);
        f.connect();
        const error = new Error('write failed');
        f.ack(error);
        f.connectionError(new Error('connection failed later'));
        f.ack();
        assert.deepEqual(f.completions, [error]);
    });

    test(`${backend}: reconnect after a failed in-flight write never resends`, t => {
        const f = fixture(t, backend);
        f.connect();
        f.ack(new Error('write failed'));
        f.connect();
        assert.equal(f.writes.length, 1);
        assert.equal(f.completions.length, 1);
    });

    test(`${backend}: connection error before first connect prevents sending the failed request later`, t => {
        const f = fixture(t, backend);
        f.connectionError(new Error('offline'));
        f.connect();
        assert.equal(f.writes.length, 0);
        assert.equal(f.completions.length, 1);
    });

    test(`${backend}: duplicate successful acks and a throwing caller still complete once`, t => {
        let calls = 0;
        const f = fixture(t, backend, () => { calls++; throw new Error('caller failed'); });
        f.connect();
        assert.doesNotThrow(() => f.ack());
        assert.doesNotThrow(() => f.ack());
        assert.doesNotThrow(() => f.connectionError(new Error('late error')));
        assert.equal(calls, 1);
        assert.equal(f.logs.filter(message => message.includes('Caught error')).length, 1);
    });

    test(`${backend}: no-callback writes can be sent`, t => {
        const f = fixture(t, backend, null);
        f.connect();
        f.ack();
        f.connect();
        assert.equal(f.writes.length, backend === 'knxjs' ? 1 : 2);
        assert.deepEqual(f.completions, []);
    });
}

test('knxjs: queued and subsequent writes share one socket and complete independently', t => {
    const f = fixture(t, 'knxjs');
    const second = t.mock.fn();
    const third = t.mock.fn();
    f.write('3/0/1', 60, second);
    f.connections[0].handlers.disconnected();
    assert.equal(f.writes.length, 0);

    f.connect();
    f.write('3/0/11', 80, third);
    assert.equal(f.connections.length, 1);
    assert.deepEqual(f.writes.map(write => [write.address, write.value]), [
        ['3/0/6', 40], ['3/0/1', 60], ['3/0/11', 80]
    ]);

    const error = new Error('second write failed');
    f.writes[1].ack(error);
    f.writes[2].ack();
    f.writes[0].ack();
    assert.deepEqual(second.mock.calls.map(call => call.arguments), [[error]]);
    assert.deepEqual(third.mock.calls.map(call => call.arguments), [[undefined]]);
    assert.deepEqual(f.completions, [undefined]);
    f.connect();
    assert.equal(f.writes.length, 3);
});

test('knxjs: a socket error retires the writer without replaying in-flight commands', t => {
    const f = fixture(t, 'knxjs');
    const old = f.connections[0];
    f.connect();
    const error = new Error('UDP failed');
    old.udp.emit('error', error);
    assert.equal(old.udp.close.mock.callCount(), 1);
    assert.deepEqual(f.completions, [error]);

    const next = t.mock.fn();
    f.write('3/0/6', 70, next);
    assert.equal(f.connections.length, 2);
    old.udp.emit('close');
    old.handlers.connected();
    f.writes[0].ack();
    assert.equal(f.writes.length, 1);
    assert.equal(next.mock.callCount(), 0);
    f.connect();
    f.ack();
    assert.equal(next.mock.callCount(), 1);
    assert.deepEqual(f.writes.map(write => write.value), [40, 70]);
    assert.deepEqual(f.completions, [error]);
});

test('knxjs: a write timed out before connect is never sent late', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t, 'knxjs');
    t.mock.timers.tick(5000);
    assert.match(f.completions[0].message, /timed out for 3\/0\/6/);
    f.connect();
    assert.equal(f.writes.length, 0);
});

test('KNX write logs show the address, value and optional inversion', t => {
    const f = fixture(t, 'knxjs');
    t.mock.method(access, 'knxwrite', () => {});
    access.setBooleanState(true, undefined, '1/1/119', false);
    access.setPercentage(30, undefined, '1/2/119', true);
    assert.deepEqual(f.logs, [
        'setBooleanState: Setting 1/1/119 Boolean to 1',
        'setPercentage: Setting 1/2/119 (reverse) percentage to 30 (70)'
    ]);
    f.connect();
    f.ack();
});

test('knxd: open-group failure is terminal even with delayed open and socket success callbacks', t => {
    const f = fixture(t, 'knxd');
    f.socketSuccess();
    const error = new Error('open failed');
    f.openResult(error);
    f.openResult();
    f.socketSuccess();
    assert.deepEqual(f.completions, [error]);
    assert.equal(f.writes.length, 0);
});

for (const backend of ['knxjs', 'knxd']) {
    test(`${backend}: completion belongs to each write request, not the shared transport module`, t => {
        const first = fixture(t, backend);
        first.connect();
        const second = fixture(t, backend);
        second.connect();
        const error = new Error('first request failed');
        first.connectionError(error);
        second.ack();
        first.ack();
        second.connectionError(new Error('late error on second request'));
        assert.deepEqual(first.completions, [error]);
        assert.deepEqual(second.completions, [undefined]);
        assert.equal(first.writes.length, 1);
        assert.equal(second.writes.length, 1);
    });
}

test('knxd: no-callback socket failure retains the existing thrown error', t => {
    const f = fixture(t, 'knxd', null);
    const logged = [];
    t.mock.method(console, 'error', message => logged.push(message));
    assert.throws(() => f.connectionError(new Error('offline')), /Cannot reach knxd or eibd service/);
    assert.match(logged[0], /offline/);
    assert.equal(f.writes.length, 0);
});
