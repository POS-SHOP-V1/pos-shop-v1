import assert from 'node:assert/strict';
import { rpcLog, rpcFail } from './src/data/supabase.js';
import { db, resetWrites, queueAdd, queueList } from './src/data/idb.js';
import * as repo from './src/data/repository.js';
import { flushSync } from './src/services/sync-engine.js';
Object.defineProperty(globalThis,'navigator',{value:{onLine:true},configurable:true});
const state = repo.getState(); await repo.loadLocalState();

// local product w/ 2 categories, dirty (new)
const p = repo.addProduct({ name:'ทดสอบ', code:'T1', price:10, costPrice:5, stock:3, categoryIds:['c1','c2'] });
state.categories.push({id:'c1',name:'a',dirty:false,serverSynced:true},{id:'c2',name:'b',dirty:false,serverSynced:true});
await repo.saveState({products:[p]});

// legacy v1.0.0 queue items: open-register + sale carrying p_shift_id
await queueAdd({ type:'open-register', args:{ p_opening_cash:100, p_device_id:'d' } });
const sale = repo.applyLocalSale ? null : null;
state.cart=[{key:'k',productId:p.id,variantId:p.variants[0].id,fractionId:null,name:'ทดสอบ',variantName:'ปกติ',unitName:'ปกติ',qty:1,price:10,costPrice:5,ratio:1}];
const s = repo.applyLocalSale({ billNumber:'S-1', method:'CASH', customerId:null, discount:0, userId:'u' });
await queueAdd({ type:'sale', billNumber:'S-1', args:{ ...s.rpcArgs, p_shift_id:'legacy-shift' } });
await repo.saveState({ bills:[s.bill], products:s.products });

resetWrites();
const res = await flushSync();
const names = rpcLog.map(x=>x.name);
console.log('rpc order:', names.join(', '));
assert.ok(!names.includes('ensure_daily_register'),'legacy open-register dropped');
const saleCall = rpcLog.find(x=>x.name==='create_sale');
assert.ok(saleCall && !('p_shift_id' in saleCall.args),'p_shift_id stripped');
assert.ok(typeof saleCall.args.p_sold_at==='string','sale time sent');
const linkCall = rpcLog.find(x=>x.name==='replace_product_links');
assert.equal(linkCall.args.p_links.length,2,'both category links sent in one atomic call');
assert.equal(res.sent,1); assert.equal((await queueList()).length,0,'queue emptied');
assert.equal(state.bills[0].syncStatus,'synced'); assert.equal(state.bills[0].serverId,'srv-1');
const w = db.writes.map(x=>x.store+':'+x.put).join(' ');
console.log('writes:',w);
assert.ok(!db.writes.some(x=>x.clear),'no full-table rewrites during sync');
console.log('A sync + legacy queue OK');

// atomic-link failure keeps product dirty (will retry), does not mark synced
const p2 = repo.addProduct({ name:'อีกตัว', code:'T2', price:1, costPrice:1, stock:1, categoryIds:['c1'] });
rpcFail.replace_product_links='violates foreign key';
let failed=null; try { await flushSync(); } catch(e){ failed=e; }
assert.match(String(failed?.message||failed),/foreign key/);
assert.equal(p2.dirty,true,'stays dirty after failed link RPC');
delete rpcFail.replace_product_links;
await flushSync(); assert.equal(p2.dirty,false);
console.log('B failure then retry OK');

// prune
const old = {...s.bill,id:'old1',billNumber:'S-0',createdAt:new Date(Date.now()-40*86400000).toISOString(),syncStatus:'synced',serverId:'x'};
state.bills.push(old); await repo.saveState({bills:[old]});
const n = await repo.pruneSyncedBills(30);
assert.equal(n,1); assert.ok(!state.bills.some(b=>b.id==='old1')); assert.ok(state.bills.some(b=>b.id===s.bill.id),'recent bill kept');
console.log('C prune OK');
