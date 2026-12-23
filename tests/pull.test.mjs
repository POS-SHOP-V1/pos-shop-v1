import assert from 'node:assert/strict';
import { server } from './src/data/supabase.js';
import { db, resetWrites } from './src/data/idb.js';
import * as repo from './src/data/repository.js';

const iso = (n) => new Date(Date.UTC(2026,11,1,0,0,0) + n*1000).toISOString().replace('Z','+00:00');
const uid = (p,i)=>`${p}${String(i).padStart(8,'0')}-0000-4000-8000-000000000000`;
let tick = 0;

// ---- seed server: 2500 products, 1 variant each (+ a few with 2), 2500 links, a few fractions
server.tables.categories=[{id:uid('c',1),parent_id:null,name:'A',icon:'x',color:'#000',display_order:1},{id:uid('c',2),parent_id:null,name:'B',icon:'x',color:'#000',display_order:2}];
server.tables.suppliers=[{id:uid('s',1),name:'S1',phone:'',address:''}];
server.tables.products=[]; server.tables.product_variants=[]; server.tables.product_categories=[]; server.tables.product_fractions=[]; server.tables.product_deletions=[]; server.tables.customers=[];
for (let i=1;i<=2500;i++){
  server.tables.products.push({id:uid('p',i),sku:'SKU'+i,name:'สินค้า '+i,image_url:null,min_stock_alert:0,is_active:true,updated_at:iso(tick++)});
  server.tables.product_variants.push({id:uid('v',i),product_id:uid('p',i),variant_name:'ปกติ',barcode:'B'+i,sku:null,price:10,cost_price:5,stock_quantity:100,stock_seeded:true,is_active:true,updated_at:iso(tick++)});
  server.tables.product_categories.push({product_id:uid('p',i),category_id:uid('c',1+(i%2))});
}
server.tables.product_fractions.push({id:uid('f',1),variant_id:uid('v',1),fraction_name:'ครึ่ง',quantity_ratio:2,price:6,barcode:null});
for (let i=1;i<=1200;i++) server.tables.customers.push({id:uid('u',i),name:'ลูกค้า'+i,phone:'',address:'',credit_limit:1000,debt:0,debt_seeded:true,is_active:true,updated_at:iso(tick++)});

const state = repo.getState();
await repo.loadLocalState();

// 1) first (full) pull beats the 1000-row cap
server.requests.length=0; resetWrites();
let r = await repo.pullMasterData();
assert.equal(state.products.length,2500,'all 2500 products pulled');
assert.equal(state.products.filter(p=>p.variants.length===1).length,2500);
assert.equal(state.customers.length,1200,'all 1200 customers pulled');
assert.equal(state.products[0].categoryIds.length,1);
assert.equal(state.products.find(p=>p.id===uid('p',1)).variants[0].fractions.length,1);
assert.ok(state.pullCursors.products && state.pullCursors.variants && state.pullCursors.customers);
console.log('1 full pull OK; requests:',server.requests.length, JSON.stringify(server.requests.reduce((a,x)=>(a[x.table]=(a[x.table]||0)+1,a),{})));
assert.equal(db.stores.products.size,2500,'persisted per-table');

// 2) delta with no change: only the 5 small requests, no product writes
server.requests.length=0; resetWrites();
r = await repo.pullMasterData();
assert.equal(r.changed,false);
assert.equal(server.requests.length,6,'6 requests when nothing changed, got '+server.requests.length);
assert.ok(!db.writes.some(w=>w.store==='products'||w.store==='customers'),'no product/customer writes: '+JSON.stringify(db.writes));
console.log('2 idle delta OK; requests:',server.requests.length,'writes:',JSON.stringify(db.writes));

// 3) other device sold item #5 -> only variant row changes
const v5=server.tables.product_variants.find(v=>v.id===uid('v',5)); v5.stock_quantity=90; v5.updated_at=iso(tick++);
server.requests.length=0; resetWrites(); const v0=repo.getDataVersion();
r = await repo.pullMasterData();
assert.equal(state.products.find(p=>p.id===uid('p',5)).variants[0].stock,90);
assert.equal(r.changed,true); assert.ok(repo.getDataVersion()>v0,'data version bumped');
const pw=db.writes.filter(w=>w.store==='products'); assert.equal(pw.length,1); assert.equal(pw[0].put,1,'only 1 product row written');
console.log('3 single-variant delta OK; requests:',server.requests.length);

// 4) product renamed + category link moved + fraction added -> children replaced
const p7=server.tables.products.find(p=>p.id===uid('p',7)); p7.name='เปลี่ยนชื่อ'; p7.updated_at=iso(tick++);
server.tables.product_categories=server.tables.product_categories.filter(l=>l.product_id!==uid('p',7)); server.tables.product_categories.push({product_id:uid('p',7),category_id:uid('c',2)},{product_id:uid('p',7),category_id:uid('c',1)});
server.tables.product_fractions.push({id:uid('f',2),variant_id:uid('v',7),fraction_name:'ส่วน',quantity_ratio:4,price:3,barcode:null});
resetWrites(); await repo.pullMasterData();
const l7=state.products.find(p=>p.id===uid('p',7));
assert.equal(l7.name,'เปลี่ยนชื่อ'); assert.equal(l7.categoryIds.length,2); assert.equal(l7.variants[0].fractions.length,1);
console.log('4 product+children replaced OK');

// 5) pending sale in queue protects local stock
const local5=state.products.find(p=>p.id===uid('p',9)); local5.variants[0].stock=97;
await (await import('./src/data/idb.js')).queueAdd({type:'sale',billNumber:'X',args:{p_items:[{variant_id:uid('v',9)}]}});
const v9=server.tables.product_variants.find(v=>v.id===uid('v',9)); v9.stock_quantity=100; v9.updated_at=iso(tick++);
await repo.pullMasterData();
assert.equal(state.products.find(p=>p.id===uid('p',9)).variants[0].stock,97,'pending op keeps local stock');
console.log('5 pending-queue protection OK');

// 6) queued hard deletion also suppresses the product before it reaches the server
state.products = state.products.filter(p=>p.id!==uid('p',10));
await repo.saveState({del:{products:[uid('p',10)]},meta:false});
await (await import('./src/data/idb.js')).queueAdd({type:'delete-entity',args:{p_kind:'product-permanent',p_id:uid('p',10)}});
server.tables.products.find(p=>p.id===uid('p',10)).updated_at=iso(tick++);
await repo.pullMasterData();
assert.equal(state.products.some(p=>p.id===uid('p',10)),false,'pending hard deletion hides the product from the next pull');
console.log('6 pending hard-delete protection OK');

// 7) locally dirty product survives a pull that changes it remotely
const p11=state.products.find(p=>p.id===uid('p',11)); p11.name='แก้ในเครื่อง'; p11.dirty=true;
const sp11=server.tables.products.find(p=>p.id===uid('p',11)); sp11.name='แก้บนเซิร์ฟเวอร์'; sp11.updated_at=iso(tick++);
await repo.pullMasterData();
assert.equal(state.products.find(p=>p.id===uid('p',11)).name,'แก้ในเครื่อง');
console.log('7 dirty row wins OK');

// 8) product deletions from another device remove even dirty local copies
const deletedProduct = server.tables.products.find(p=>p.id===uid('p',11));
server.tables.products = server.tables.products.filter(p=>p.id!==uid('p',11));
server.tables.product_variants = server.tables.product_variants.filter(v=>v.product_id!==uid('p',11));
server.tables.product_categories = server.tables.product_categories.filter(l=>l.product_id!==uid('p',11));
server.tables.product_deletions.push({product_id:uid('p',11),updated_at:iso(tick++)});
resetWrites(); r = await repo.pullMasterData();
assert.equal(state.products.some(p=>p.id===uid('p',11)),false,'server tombstone overrides dirty local product');
assert.equal(db.stores.products.has(uid('p',11)),false,'deleted product removed from IndexedDB');
assert.equal(r.changed,true);
console.log('8 product tombstone propagation OK');

// 9) saveState writes only what it is told to
const p12 = state.products.find(p=>p.id===uid('p',12));
resetWrites(); await repo.saveState({products:[p12],meta:false});
assert.deepEqual(db.writes,[{store:'products',clear:false,put:1,del:0}]);
resetWrites(); await repo.saveState();
assert.deepEqual(db.writes.map(w=>w.store),['meta']);
console.log('9 row-level saveState OK');

// 10) force pull concurrent with a normal pull
server.requests.length=0;
const a=repo.pullMasterData(); const b=repo.pullMasterData({force:true});
await Promise.all([a,b]);
console.log('10 concurrent pull requests:',server.requests.length,'(force requested; see below)');
console.log('ALL DONE');
