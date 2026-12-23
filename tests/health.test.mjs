import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeName, findDuplicateGroups, deactivateDuplicates, inspectProductQuality, findingsToCsv, splitExistingNames } from '../src/features/product-health.js';

const product = (id, name, variant = {}, extra = {}) => ({ id, name, ...extra, variants:[{ id:`v-${id}`, name:'อัน', price:10, costPrice:5, stock:0, fractions:[], ...variant }] });

test('ชื่อต่างกันแค่รูปแบบถือว่าซ้ำ แต่คนละขนาดไม่ซ้ำ', () => {
  assert.equal(normalizeName('สายคู่  2 X 1.5 '), normalizeName('สายคู่ 2x1.5'));
  assert.equal(normalizeName('ก๊อก 1/2”'), normalizeName("ก๊อก 1/2''"));
  assert.notEqual(normalizeName('ข้อต่อ 1/2"'), normalizeName('ข้อต่อ 1-1/2"'));
});

test('กลุ่มที่เหมือนกันปิดได้อย่างปลอดภัย และเก็บตัวที่มีสต็อก', () => {
  const rows = [product('a', 'ตะปู'), product('b', 'ตะปู ', { stock:3 })];
  const [group] = findDuplicateGroups(rows);
  assert.equal(group.keeperId, 'b');
  assert.equal(group.safe, true);
  assert.deepEqual(deactivateDuplicates(group).map(p => p.id), ['a']);
  assert.equal(rows[0].active, false);
  assert.equal(rows[0].dirty, true);
  assert.equal(rows[1].variants[0].stock, 3);
  assert.equal(findDuplicateGroups(rows).length, 0);
});

test('กลุ่มที่ราคา หน่วย บาร์โค้ด หรือสต็อกต่างกันต้องให้คนตรวจ', () => {
  for (const other of [{ price:12 }, { name:'กล่อง' }, { barcode:'123' }]) {
    assert.equal(findDuplicateGroups([product('a', 'x', { stock:1 }), product('b', 'x', other)])[0].safe, false);
  }
  assert.equal(findDuplicateGroups([product('a', 'x', { stock:1 }), product('b', 'x', { stock:2 })])[0].safe, false);
});

test('แจ้งราคา/ทุนผิดปกติ และข้ามสินค้าที่เลิกขาย', () => {
  const types = inspectProductQuality([
    product('a', 'A', { price:0 }), product('b', 'B', { price:4 }), product('c', 'C', { costPrice:0 }),
    product('d', 'D', { price:0 }, { active:false })
  ]).map(f => `${f.productId}:${f.type}`);
  assert.deepEqual(types, ['a:price-zero', 'b:price-below-cost', 'c:cost-zero']);
});

test('รายงาน CSV กันสูตร และการนำเข้าซ้ำถูกแยกออก', () => {
  assert.match(findingsToCsv([{ type:'price-zero', productName:'=1+1', detail:'d', productId:'a' }]), /"'=1\+1"/);
  const { fresh, repeated } = splitExistingNames([product('n', 'ตะปู'), product('m', 'ค้อน')], [product('a', ' ตะปู')]);
  assert.deepEqual([fresh.length, repeated.length], [1, 1]);
});

test('CSV รับหมวดหมู่ สต็อกขั้นต่ำ และสถานะ', async () => {
  const { parseProductCsv } = await import('../src/features/product-management.js');
  let id = 0;
  const { products } = parseProductCsv('ชื่อสินค้า,รหัสสินค้า,รุ่น,ราคาขาย,ราคาทุน,หมวดหมู่,สต็อกขั้นต่ำ,สถานะ\nA,P1,S,5,4,ประปา,2,ระงับการขาย\nA,P1,L,8,6,ประปา,2,', [], () => `i${++id}`, Number);
  assert.equal(products.length, 1);
  assert.deepEqual([products[0].categoryName, products[0].minStockAlert, products[0].active, products[0].variants.length], ['ประปา', 2, false, 2]);
});
