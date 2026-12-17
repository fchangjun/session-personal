// Packaged only by the test build. No real account, network, Chrome or Keychain.
import { PersonalService } from '../src/personal-service.js';
import { serve } from '../src/personal-transport.js';
import { AppError } from '../src/errors.js';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';

const context = new EventEmitter();
context.close = async () => {};
context.pages = () => [{ bringToFront: async () => {} }];
let accountChecks = 0;
let checkouts = 0;
let directAttempts = 0, relayAttempts = 0;
const runtime = {
  async bridge(node) {
    assert.equal(node.host, '192.0.2.1');
    assert.equal(node.password,'sample-password');
    if (node.relayMode === 'direct') {
      assert.equal(++directAttempts,1);
      throw new AppError('PROXY_SOURCE_RESTRICTED','local fixture only');
    }
    assert.equal(directAttempts,1);
    assert.equal(node.relayMode,'system');
    const testing = relayAttempts++ === 0;
    assert.equal(node.protocol,testing ? 'auto' : 'socks5');
    assert.equal(node.dnsMode,testing ? 'auto' : 'proxy');
    Object.assign(node,{protocol:'socks5',dnsMode:'proxy'});
    return { close: async () => {} };
  },
  async launch(_dir,_bridge,{environment}) {
    assert.equal(environment.engine,'chrome');
    assert.equal(environment.networkMode,'proxy');
    return context;
  },
  async probe() { return '203.0.113.9'; },
  async inject(_context,value) { assert.equal(value,'fixture-session'); },
  async navigate() {},
  async verify() {
    if (++accountChecks <= 4) return {kind:'invalid',reason:'no-user'};
    return {kind:'authenticated',account:{email:'lin@example.test',plan:'free'}};
  },
  async prepareCheckout(_context,details,{plan}) {
    assert.equal(plan,'plus');
    assert.equal(details.autoPay,false);
    assert.equal(details.cardNumber,'4242424242424242');
    assert.equal(details.expiry,'12/35');
    if (++checkouts === 1) {
      assert.equal(details.cvc,'321');
      assert.deepEqual(details.billing,{name:'Test Holder',country:'US',line1:'16 Example Road',line2:'',
        city:'Nashua',region:'NH',postalCode:'03060'});
    } else {
      assert.equal(details.billing.city,'Sample City');
    }
    return {plan};
  },
};
const service = new PersonalService({runtime, installed: async () => true});
service.manager.accountRetryDelays = [180,260,380];
await serve(service);
