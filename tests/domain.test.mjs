import test from 'node:test';
import assert from 'node:assert/strict';
import { addProduct, addCategory, addToCart, cartTotals, applyLocalSale, getState, calculateSellingPrice } from '../src/data/repository.js';
import { parseProductCsv, inspectProductHealth, duplicateProductIds, repairProductWhitespace } from '../src/features/product-management.js';
import { playSoundEffect } from '../src/services/sound-effects.js';
import { getDailyRegisterId } from '../src/services/daily-register.js';

const state = getState();

test('New catalog entities use UUIDs and preserve category parent relationship', () => {
  state.categories.length = 0;
  const root = addCategory({ name:'เครื่องดื่ม' });
  const child = addCategory({ name:'น้ำดื่ม', parentId:root.id });
  const product = addProduct({ name:'น้ำเปล่า', code:'WATER-01', price:10, costPrice:4, stock:24, categoryIds:[child.id] });
  assert.match(root.id, /^[0-9a-f-]{36}$/i);
  assert.equal(child.parentId, root.id);
  assert.deepEqual(product.categoryIds, [child.id]);
  assert.equal(product.variants[0].openingStock, 24);
  assert.equal(product.variants[0].stockSeeded, false);
});

test('Cart totals are rounded to two decimals and discount is capped', () => {
  state.cart.length = 0;
  const product = { id:'p1', name:'Item' };
  const variant = { id:'v1', name:'ปกติ', price:10.25, costPrice:3, stock:10 };
  addToCart(variant, product);
  addToCart(variant, product);
  assert.deepEqual(cartTotals(3), { subtotal:20.5, discountAmount:3, total:17.5 });
  assert.deepEqual(cartTotals(999), { subtotal:20.5, discountAmount:20.5, total:0 });
});

test('Daily register UUID is deterministic for the same Bangkok date', async () => {
  const first = await getDailyRegisterId('2026-12-19');
  const second = await getDailyRegisterId('2026-12-19');
  const next = await getDailyRegisterId('2026-12-20');
  assert.equal(first, second);
  assert.equal(first, '3a28ddff-fa9a-521b-8948-5e3d0eb2ce85');
  assert.notEqual(first, next);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/i);
});


test('Local sale creates a server-compatible RPC payload and decrements stock once', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'ทดสอบขาย', code:'TEST-SALE', price:12.5, costPrice:5, stock:10 });
  const variant = product.variants[0];
  addToCart(variant, product); addToCart(variant, product);
  const { bill, rpcArgs } = applyLocalSale({ billNumber:'TEST-BILL-1', method:'CASH', customerId:null, discount:2.5, userId:'owner-id' });
  assert.equal(bill.total, 22.5);
  assert.equal(variant.stock, 8);
  assert.equal('p_shift_id' in rpcArgs, false);
  assert.ok(rpcArgs.p_sold_at);
  assert.equal(rpcArgs.p_expected_total, 22.5);
  assert.equal(rpcArgs.p_items[0].variant_id, variant.id);
  assert.equal(state.cart.length, 0);
});

test('Fraction sale converts the sold fraction to base-stock quantity', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'แบ่งขาย', code:'TEST-FRACTION', price:40, costPrice:20, stock:10 });
  const variant = product.variants[0];
  const fraction = { id:'fraction-1', name:'ครึ่งหน่วย', ratio:2, price:25 };
  variant.fractions.push(fraction);
  addToCart(variant, product, fraction);
  const { rpcArgs } = applyLocalSale({ billNumber:'TEST-BILL-2', method:'CASH', customerId:null, discount:0, userId:'owner-id' });
  assert.equal(variant.stock, 9.5);
  assert.equal(rpcArgs.p_items[0].fraction_id, 'fraction-1');
});

test('Fraction sale rounds remaining stock to four decimal places', () => {
  state.cart.length = 0;
  const product = addProduct({ name:'แบ่งสามส่วน', code:'TEST-FRACTION-ROUND', price:40, costPrice:20, stock:5 });
  const variant = product.variants[0];
  const fraction = { id:'fraction-third', name:'หนึ่งในสาม', ratio:3, price:15 };
  variant.fractions.push(fraction);
  addToCart(variant, product, fraction);
  applyLocalSale({ billNumber:'TEST-BILL-ROUND', method:'CASH', customerId:null, discount:0, userId:'owner-id' });
  assert.equal(variant.stock, 4.6667);
});

test('Missing sale price defaults to the entered cost price', () => {
  const product = addProduct({ name:'สินค้าไม่มีราคาขาย', code:'TEST-COST', costPrice:17.5, stock:2 });
  assert.equal(product.variants[0].price, 17.5);
  assert.equal(product.variants[0].costPrice, 17.5);
});

test('Selling price calculator and fractional product creation validate their values', () => {
  assert.equal(calculateSellingPrice(100, 25), 125);
  assert.throws(() => calculateSellingPrice(-1, 25), /ราคาทุน/);
  assert.throws(() => calculateSellingPrice(100, -5), /กำไร/);
  const product = addProduct({
    name:'สินค้าแยกหน่วย',
    code:'TEST-FRACTION-CREATE',
    price:120,
    costPrice:80,
    stock:10,
    fractions:[{ name:'แพ็ก', ratio:12, price:12, barcode:'TEST-FRACTION-BARCODE' }]
  });

  test('Product health inspection finds invalid values and duplicate identifiers', () => {
    const findings = inspectProductHealth([
      {
        id:'health-1', name:'สินค้า A', code:'DUP',
        variants:[{
          id:'variant-1', name:'ปกติ', barcode:'BAR-DUP', price:10, costPrice:4, stock:2,
          fractions:[{ id:'fraction-1', name:'แพ็ก', ratio:0, price:-1, barcode:'BAR-DUP' }]
        }]
      },
      {
        id:'health-2', name:'สินค้า B', code:'dup',
        variants:[{ id:'variant-2', name:'', barcode:'', price:NaN, costPrice:-1, stock:-1, fractions:[] }]
      }
    ]);
    assert.ok(findings.some(item => item.type === 'product-code-duplicate' && item.productId === 'health-1'));
    assert.ok(findings.some(item => item.type === 'product-code-duplicate' && item.productId === 'health-2'));
    assert.ok(findings.some(item => item.type === 'barcode-duplicate' && item.fractionId === 'fraction-1'));
    assert.ok(findings.some(item => item.type === 'fraction-ratio' && item.fractionId === 'fraction-1'));
    assert.ok(findings.some(item => item.type === 'fraction-price' && item.fractionId === 'fraction-1'));
    assert.ok(findings.some(item => item.type === 'variant-name' && item.variantId === 'variant-2'));
    assert.ok(findings.some(item => item.type === 'variant-price' && item.variantId === 'variant-2'));
    assert.ok(findings.some(item => item.type === 'variant-costPrice' && item.variantId === 'variant-2'));
    assert.ok(findings.some(item => item.type === 'variant-stock' && item.variantId === 'variant-2'));
    assert.ok(inspectProductHealth([null]).some(item => item.type === 'product-row'));
  });

  test('Safe health repair trims descriptive names without changing identifiers', () => {
    const product = {
      id:'health-trim', name:' Product ', code:' CODE ',
      variants:[{ id:'variant-trim', name:' Unit ', fractions:[{ id:'fraction-trim', name:' Pack ' }] }]
    };
    const { touched, repaired } = repairProductWhitespace([product, null]);
    assert.equal(repaired, 3);
    assert.deepEqual(touched, [product]);
    assert.equal(product.name, 'Product');
    assert.equal(product.variants[0].name, 'Unit');
    assert.equal(product.variants[0].fractions[0].name, 'Pack');
    assert.equal(product.code, ' CODE ');
    assert.equal(product.dirty, true);
  });

  test('Bulk duplicate selection deduplicates product IDs and ignores non-duplicate findings', () => {
    assert.deepEqual(duplicateProductIds([
      { type:'product-code-duplicate', productId:'p1' },
      { type:'barcode-duplicate', productId:'p1' },
      { type:'fraction-name-duplicate', productId:'p2' },
      { type:'variant-price', productId:'p3' },
      { type:'barcode-duplicate', productId:'' }
    ]), ['p1','p2']);
  });
  assert.equal(product.variants[0].fractions[0].name, 'แพ็ก');
  assert.equal(product.variants[0].fractions[0].ratio, 12);
  assert.throws(() => addProduct({
    name:'หน่วยย่อยผิด',
    code:'TEST-FRACTION-BAD',
    fractions:[{ name:'ชิ้น', ratio:0, price:5, barcode:'' }]
  }), /อัตราส่วนหน่วยย่อย/);
});

test('Explicit zero prices are preserved and blank CSV prices alone use cost', () => {
  const rows = parseProductCsv(
    'name,code,barcode,price,cost,stock\nZero,CSV-ZERO,BC-ZERO,0,17.5,2\nBlank,CSV-BLANK,BC-BLANK,,4,1',
    state.products,
    (() => { let id = 0; return () => `csv-${++id}`; })(),
    value => Math.round(Number(value) * 100) / 100
  );
  assert.equal(rows.products[0].variants[0].price, 0);
  assert.equal(rows.products[1].variants[0].price, 4);
  assert.equal(rows.zeroPriceCount, 1);
  const zeroProduct = addProduct({ name:'ขายฟรี', code:'TEST-ZERO-PRICE', price:0, costPrice:3, stock:0 });
  assert.equal(zeroProduct.variants[0].price, 0);
});

test('CSV import rejects duplicate identifiers and invalid numeric values before returning rows', () => {
  const makeIds = (() => { let id = 0; return () => `bad-csv-${++id}`; })();
  assert.throws(() => parseProductCsv(
    'name,code,barcode,price,cost,stock\nOne,EXISTING,BC-1,2,1,1',
    [{ id:'existing', code:'existing', variants:[] }], makeIds, Number
  ), /รหัสสินค้าซ้ำ/);
  assert.throws(() => parseProductCsv(
    'name,code,barcode,price,cost,stock\nOne,CODE-1,BC-1,-1,1,1',
    [], makeIds, Number
  ), /ข้อมูลราคา\/ทุน\/สต็อกไม่ถูกต้อง/);
  assert.throws(() => parseProductCsv(
    'name,code,barcode,price,cost,stock\nOne,CODE-1,BC-1,1,1,1\nTwo,CODE-2,bc-1,1,1,1',
    [], makeIds, Number
  ), /บาร์โค้ดซ้ำ/);
});

test('Invalid product amounts and cart discounts are rejected without adding products', () => {
  const before = state.products.length;
  assert.throws(() => addProduct({ name:'Invalid', code:'TEST-INVALID', price:'NaN', costPrice:2, stock:1 }), /ราคาขาย/);
  assert.equal(state.products.length, before);
  assert.throws(() => cartTotals('not-a-number'), /ส่วนลด/);
});

test('Sale validation blocks combined fractional and whole-unit overselling', () => {
  state.cart.length = 0;
  state.settings.preventNegativeStock = true;
  const product = addProduct({ name:'สต็อกจำกัด', code:'TEST-STOCK-LIMIT', price:10, costPrice:2, stock:1 });
  const variant = product.variants[0];
  const fraction = { id:'half-stock', name:'ครึ่งหน่วย', ratio:2, price:6 };
  variant.fractions.push(fraction);
  addToCart(variant, product);
  addToCart(variant, product, fraction);
  assert.throws(() => applyLocalSale({ billNumber:'TEST-STOCK-LIMIT', method:'CASH', discount:0 }), /สต็อกไม่เพียงพอ/);
  assert.equal(variant.stock, 1);
  assert.equal(state.bills.some(bill => bill.billNumber === 'TEST-STOCK-LIMIT'), false);
  state.settings.preventNegativeStock = false;
  state.cart.length = 0;
});

test('Sound effects respect the off switch and unsupported audio devices', () => {
  assert.equal(playSoundEffect('price', false), false);
  if (!globalThis.AudioContext && !globalThis.webkitAudioContext) assert.equal(playSoundEffect('price', true), false);
});
