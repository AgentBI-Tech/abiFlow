// IPv4 DNS 垫片：强制 dns.lookup 走 IPv4，规避部分环境 Node 内置 fetch(undici)
// 走 IPv6 时 ETIMEDOUT 的问题。随 abiFlow 二进制分发，通过 NODE_OPTIONS=--require
// 注入到 npx/node 子进程；只影响该子进程内的 DNS 解析，不改系统设置，用户机器通用。
const dns = require('node:dns');
const origLookup = dns.lookup;
dns.lookup = function (hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  options = { ...(options || {}) };
  options.family = 4;
  return origLookup.call(this, hostname, options, callback);
};
