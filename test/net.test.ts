// Address handling behind a hosting proxy: which header is believed, and what counts as the same network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.EDUCRM_DEMO = '1';
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-net-'));
process.env.EDUCRM_IP_HEADER = 'cf-connecting-ip,x-forwarded-for';
process.env.EDUCRM_TRUSTED_HOPS = '2';
const { clientIp, inCidr, networkOf } = await import('../server/net.ts');

const req = (headers: Record<string, string>) => ({ headers, socket: { remoteAddress: '::ffff:10.0.0.9' } }) as any;

test('the edge header wins over a forwarded chain the visitor can forge', () => {
  assert.equal(clientIp(req({ 'cf-connecting-ip': '49.36.0.21', 'x-forwarded-for': '10.20.0.5, 49.36.0.21, 172.68.1.1' })), '49.36.0.21');
});

test('a forwarded chain is read from the trusted end, so a forged first entry is ignored', () => {
  assert.equal(clientIp(req({ 'x-forwarded-for': '10.20.0.5, 49.36.0.21, 172.68.1.1' })), '49.36.0.21');
});

test('with no proxy header the socket address is used, and junk in a header is not believed', () => {
  assert.equal(clientIp(req({})), '10.0.0.9');
  assert.equal(clientIp(req({ 'cf-connecting-ip': 'not-an-address' })), '10.0.0.9');
});

test('an IPv6 line is one /64 network; an IPv4 address stands alone', () => {
  assert.equal(networkOf('203.0.113.7'), '203.0.113.7');
  const net = networkOf('2401:4900:1c5a:9f00:8d1:22ff:fe33:4455');
  assert.ok(inCidr('2401:4900:1c5a:9f00:aaaa:bbbb:cccc:dddd', net));
  assert.ok(!inCidr('2401:4900:1c5a:9f01::1', net));
  assert.ok(inCidr('10.20.3.4', '10.20.0.0/16') && !inCidr('10.21.3.4', '10.20.0.0/16'));
});
