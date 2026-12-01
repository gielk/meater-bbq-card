const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate: flushHistory } = require("node:timers/promises");
const vm = require("node:vm");

const source = readFileSync(path.join(__dirname, "../meater-bbq-card.js"), "utf8");
const probeA = "sensor.probe_a_internal_temperature";
const probeB = "sensor.probe_b_internal_temperature";

function createHistoryCard() {
  const elements = new Map();
  const timers = new Map();
  const requests = [];
  let now = Date.parse("2026-11-22T18:00:00Z");
  vm.runInNewContext(source, {
    Date: class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [now]));
      }

      static now() {
        return now;
      }
    },
    HTMLElement: class {
      attachShadow() {
        this.shadowRoot = {
          addEventListener() {},
          removeEventListener() {},
          querySelector: () => null,
        };
      }
    },
    customElements: {
      define: (name, element) => elements.set(name, element),
      get: (name) => elements.get(name),
    },
    window: {
      setTimeout(callback, delay) {
        timers.set(callback, now + delay);
        return callback;
      },
      clearTimeout: (handle) => timers.delete(handle),
    },
    console: { info() {} },
  });
  const HistoryCard = elements.get("meater-probe-history-card");
  const card = new HistoryCard();
  const hass = {
    states: { [probeA]: { state: "35" }, [probeB]: { state: "48" } },
    callWS: (payload) =>
      new Promise((resolve, reject) => requests.push({ payload, resolve, reject })),
  };
  card.setConfig({ core_temp: probeA });
  card.hass = hass;
  const connect = () => {
    card.isConnected = true;
    card.connectedCallback();
  };
  connect();
  return {
    card,
    hass,
    requests,
    timers,
    connect,
    disconnect() {
      card.isConnected = false;
      card.disconnectedCallback();
    },
    advance(milliseconds) {
      now += milliseconds;
      for (const [callback, due] of timers) {
        if (due <= now) {
          timers.delete(callback);
          callback();
        }
      }
    },
  };
}

for (const staleFirst of [true, false]) {
  test(`switching probes discards a stale response that settles ${staleFirst ? "first" : "last"}`, async () => {
    const { card, requests, timers } = createHistoryCard();
    card.setConfig({ core_temp: probeB });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].payload.entity_ids[0], probeA);
    assert.equal(requests[1].payload.entity_ids[0], probeB);
    if (staleFirst) {
      requests[0].resolve({ [probeA]: [{ s: "35", lu: 1800000000 }] });
      await flushHistory();
      assert.match(card.shadowRoot.innerHTML, /Loading history/);
      assert.equal(timers.size, 0);
    }
    requests[1].resolve({ [probeB]: [{ s: "48", lu: 1800000000 }] });
    await flushHistory();
    if (!staleFirst) {
      requests[0].reject(new Error("Stale response failed"));
      await flushHistory();
    }
    assert.equal(card._historySeries().core[0].value, 48);
    assert.equal(timers.size, 1);
  });
}

test("history loading stops on disconnect and restarts on reconnect", async () => {
  const { card, connect, disconnect, requests, timers } = createHistoryCard();
  disconnect();
  requests[0].resolve({ [probeA]: [{ s: "35", lu: 1800000000 }] });
  await flushHistory();
  assert.equal(card._historySeries().core.length, 0);
  assert.equal(timers.size, 0);
  connect();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].payload.entity_ids[0], probeA);
});

test("fresh history survives a style edit, but a new range fetches immediately", async () => {
  const { card, hass, requests, advance, connect, disconnect, timers } = createHistoryCard();
  requests[0].resolve({ [probeA]: [{ s: "35", lu: 1800000000 }] });
  await flushHistory();
  advance(120_000);
  disconnect();
  assert.equal(timers.size, 0);
  connect();
  card.setConfig({ core_temp: probeA, name: "Probe graph" });
  card.hass = hass;
  assert.equal(requests.length, 1);
  assert.equal(card._historySeries().core[0].value, 35);
  advance(179_999);
  assert.equal(requests.length, 1);
  advance(1);
  assert.equal(requests.length, 2);
  card.setConfig({ core_temp: probeA, hours_to_show: 6 });
  assert.equal(requests.length, 3);
  const { start_time, end_time } = requests[2].payload;
  assert.equal(Date.parse(end_time) - Date.parse(start_time), 6 * 60 * 60 * 1000);
});
