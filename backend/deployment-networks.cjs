'use strict';
const { requireValue: check } = require('./chain.cjs');
// Product admission policy only. Never apply to RPC/inspection helpers or ops.
const labels = require('./network-labels.json');
// Only names and native symbols are shared with the browser. Admission and RPCs stay here.
function network(chainId, defaultRPC) {
  const { name, native } = labels[chainId];
  return Object.freeze({ chainId, name, defaultRPC, nativeSymbol: native });
}
const OPEN_NETWORKS = Object.freeze([
  network(56, 'https://bsc-rpc.publicnode.com/'),
  network(42161, 'https://arbitrum-one-rpc.publicnode.com/'),
  network(8453, 'https://base-rpc.publicnode.com/'),
  network(9745, 'https://rpc.plasma.to/'),
  network(196, 'https://xlayerrpc.okx.com/'),
  network(97, 'https://bsc-testnet-rpc.publicnode.com'),
  network(11155111, 'https://ethereum-sepolia-rpc.publicnode.com')
]);
function requireOpenNetwork(input, networks = OPEN_NETWORKS) {
  const network = networks.find(n => n.chainId === Number(input?.chainId));
  check(network, 'DEPLOYMENT_NETWORK_NOT_OPEN', 403);
  return network;
}
module.exports = { OPEN_NETWORKS, requireOpenNetwork };
