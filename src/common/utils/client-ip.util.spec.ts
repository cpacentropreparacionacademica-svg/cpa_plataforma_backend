import { isPrivateIp, rateLimitIp } from './client-ip.util';

describe('rateLimitIp', () => {
  it.each([
    ['203.0.113.5', '203.0.113.5'],
    ['::ffff:203.0.113.5', '203.0.113.5'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:DB8:1:2::9', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    [undefined, 'unknown'],
  ])('%s se cuenta como %s', (input, expected) => expect(rateLimitIp(input)).toBe(expected));
});

describe('isPrivateIp', () => {
  it.each(['127.0.0.1', '10.0.0.4', '172.18.0.3', '192.168.1.9', '100.101.102.103', '::1', 'fd7a:115c::1', '::ffff:10.0.0.1'])(
    '%s es privada',
    (ip) => expect(isPrivateIp(ip)).toBe(true),
  );
  it.each(['203.0.113.5', '172.32.0.1', '100.128.0.1', '2001:db8::1'])('%s es pública', (ip) => expect(isPrivateIp(ip)).toBe(false));
});
