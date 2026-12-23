import { APP_VERSION, SCHEMA_VERSION, money, newId, roundMoney, todayKey } from './core/config.js';
import { loadLocalState, saveState, getState, pullMasterData, addProduct, addCustomer, addSupplier, addCategory, addToCart, cartTotals, applyLocalSale, getDataVersion, bumpDataVersion, pruneSyncedBills } from './data/repository.js';
import { getSupabaseConfig, saveSupabaseConfig, getSupabase, getSession, signIn, signOut, bootstrapOwner } from './data/supabase.js';
import { getDeviceId } from './core/device.js';
import { enqueueOperation, flushSync, syncStatus, listQueuedOperations, retryQueuedOperation, removeQueuedOperation } from './services/sync-engine.js';
import { importImages } from './services/image-import.js';
import { queueList, queueClear, queueAdd, TABLES } from './data/idb.js';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const state = getState();
let activePage = 'sale';
let activeCategory = null;
let ownerId = null;
let productPage = 1;
const debounce = (fn, ms) => { let timer; return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); }; };

function showMessage(message, isError = false) {
  const node = $('auth-message');
  if (!node) return alert(message);
  node.textContent = message;
  node.classList.toggle('error', isError);
  node.classList.remove('hidden');
}

function setNetworkState() {
  const dot = $('network-dot'), label = $('network-label');
  if (!dot || !label) return;
  dot.className = `online ${navigator.onLine ? 'on' : 'off'}`;
  label.textContent = navigator.onLine ? 'ออนไลน์' : 'ออฟไลน์';
}

function openPage(name) {
  activePage = name;
  document.querySelectorAll('.page').forEach(page => page.classList.toggle('active', page.id === `page-${name}`));
  document.querySelectorAll('.nav-btn').forEach(button => button.classList.toggle('active', button.dataset.page === name));
  if (name === 'products') renderProducts();
  if (name === 'customers') renderCustomers();
  if (name === 'purchasing') renderPurchasing();
  if (name === 'reports') renderReports();
  if (name === 'settings') renderSettings();
}

function animateCart() { const button = $('cart-fab'); button.classList.remove('pop'); void button.offsetWidth; button.classList.add('pop'); }

function showCart(open = true) {
  $('cart-panel').classList.toggle('open', open);
  $('cart-backdrop').classList.toggle('show', open);
}

function getVariantRows() {
  return state.products.filter(p => p.active !== false).flatMap(product => (product.variants || []).filter(v => v.active !== false).map(variant => ({ product, variant })));
}

function renderCategories() {
  const roots = state.categories.filter(c => !c.parentId).sort((a,b) => Number(a.displayOrder || 0) - Number(b.displayOrder || 0));
  const selectedChild = state.categories.find(c => c.id === activeCategory && c.parentId);
  const childParentId = selectedChild?.parentId || activeCategory;
  const children = childParentId ? state.categories.filter(c => c.parentId === childParentId) : [];
  const buttons = [
    `<button class="chip ${activeCategory === null ? 'active' : ''}" data-category="">ทั้งหมด</button>`,
    ...roots.map(c => `<button class="chip ${activeCategory === c.id || (selectedChild && selectedChild.parentId === c.id) ? 'active' : ''}" data-category="${esc(c.id)}">${esc(c.icon || '📁')} ${esc(c.name)}</button>`),
    ...children.map(c => `<button class="chip ${activeCategory === c.id ? 'active' : ''}" data-category="${esc(c.id)}">↳ ${esc(c.name)}</button>`)
  ];
  $('sale-categories').innerHTML = buttons.join('');
}

function selectCategory(id) {
  activeCategory = id || null;
  salePage = 1;
  renderCategories(); renderSaleProducts();
}

// ---- หน้าขาย: ดัชนีค้นหา + แสดงทีละหน้า ----
// สร้างข้อความค้นหา (ตัวพิมพ์เล็ก) ของทุกรุ่นสินค้าไว้ล่วงหน้าครั้งเดียว แล้วสร้างใหม่เฉพาะตอนข้อมูลสินค้าเปลี่ยน
// (ตัวนับ getDataVersion) แทนการวนทุกสินค้าและแปลงตัวพิมพ์ทุกฟิลด์ทุกครั้งที่พิมพ์/กด
const SALE_PAGE_SIZE = 48;
let salePage = 1;
const saleIndex = { version: -1, rows: [], byVariant: new Map() };

function buildSaleIndex() {
  const rows = [], byVariant = new Map();
  for (const product of state.products) {
    if (product.active === false) continue;
    for (const variant of product.variants || []) {
      if (variant.active === false) continue;
      const text = [product.name, product.code, variant.name, variant.barcode, variant.sku, ...(variant.fractions || []).flatMap(f => [f.name, f.barcode])]
        .map(v => String(v || '')).join('\u0001').toLocaleLowerCase('th');
      const entry = { product, variant, text };
      rows.push(entry); byVariant.set(variant.id, entry);
    }
  }
  saleIndex.rows = rows; saleIndex.byVariant = byVariant; saleIndex.version = getDataVersion();
}

function ensureSaleIndex() { if (saleIndex.version !== getDataVersion()) buildSaleIndex(); }

function saleCardHtml({ product, variant }) {
  return `
    <div class="product-card">
      <button class="product-main" data-add="${esc(variant.id)}" style="display:block;width:100%;padding:0;text-align:left;background:transparent;color:inherit">
        ${product.imageUrl ? `<img src="${esc(product.imageUrl)}" alt="${esc(product.name)}" loading="lazy" decoding="async">` : '<div style="height:105px;display:grid;place-items:center;background:#eff6ff;font-size:30px">📦</div>'}
        <div class="pbody"><div class="pname">${esc(product.name)}${variant.name && variant.name !== 'ปกติ' ? ` · ${esc(variant.name)}` : ''}</div><div class="price">${money(variant.price)}</div><div class="stock">คงเหลือ ${Number(variant.stock || 0).toLocaleString('th-TH')}</div></div>
      </button>
      ${(variant.fractions || []).length ? `<div style="padding:0 8px 8px;display:grid;gap:5px">${variant.fractions.map(f => `<button class="chip" data-add-fraction="${esc(f.id)}" data-variant="${esc(variant.id)}">✂ ${esc(f.name)} · ${money(f.price)}</button>`).join('')}</div>` : ''}
    </div>`;
}

function renderSaleProducts() {
  ensureSaleIndex();
  const tokens = $('sale-search').value.trim().toLocaleLowerCase('th').split(/\s+/).filter(Boolean);
  let categorySet = null;
  if (activeCategory) {
    categorySet = new Set([activeCategory]);
    for (const c of state.categories) if (c.parentId === activeCategory) categorySet.add(c.id);
  }
  const filtered = saleIndex.rows.filter(({ product, text }) =>
    (!categorySet || (product.categoryIds || []).some(id => categorySet.has(id))) && tokens.every(token => text.includes(token)));
  const pageCount = Math.max(1, Math.ceil(filtered.length / SALE_PAGE_SIZE));
  salePage = Math.min(Math.max(1, salePage), pageCount);
  const first = (salePage - 1) * SALE_PAGE_SIZE;
  const visible = filtered.slice(first, first + SALE_PAGE_SIZE);
  $('sale-products').innerHTML = visible.length ? visible.map(saleCardHtml).join('') : '<div class="empty" style="grid-column:1/-1">ไม่พบสินค้า</div>';
  $('sale-page-label').textContent = `แสดง ${filtered.length ? first + 1 : 0}-${first + visible.length} จาก ${filtered.length.toLocaleString('th-TH')} รายการ · หน้า ${salePage}/${pageCount}`;
  $('sale-page-prev').disabled = salePage <= 1;
  $('sale-page-next').disabled = salePage >= pageCount;
  $('sale-pager').classList.toggle('hidden', filtered.length <= SALE_PAGE_SIZE);
}

function changeSalePage(delta) {
  salePage = Math.max(1, salePage + delta);
  renderSaleProducts();
  $('sale-products').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

// ผูกคลิกครั้งเดียวที่กริด (event delegation) แทนการผูกปุ่มทุกใบทุกครั้งที่วาดใหม่
function handleSaleGridClick(event) {
  const fractionButton = event.target.closest('[data-add-fraction]');
  const addButton = fractionButton ? null : event.target.closest('[data-add]');
  const variantId = fractionButton?.dataset.variant || addButton?.dataset.add;
  if (!variantId) return;
  ensureSaleIndex();
  const entry = saleIndex.byVariant.get(variantId);
  if (!entry) return;
  const fraction = fractionButton ? entry.variant.fractions?.find(f => f.id === fractionButton.dataset.addFraction) : null;
  if (fractionButton && !fraction) return;
  addToCart(entry.variant, entry.product, fraction);
  saveState(); renderCart(); animateCart();
}

function renderCart() {
  const totals = cartTotals($('cart-discount').value);
  $('cart-count').textContent = state.cart.reduce((n, line) => n + line.qty, 0);
  $('cart-total').textContent = money(totals.total);
  $('cart-subtotal').textContent = money(totals.subtotal);
  $('cart-grand').textContent = money(totals.total);
  $('cart-lines').innerHTML = state.cart.length ? state.cart.map(line => `
    <div class="cart-line"><div><b>${esc(line.name)}</b><div class="muted" style="font-size:12px">${esc(line.variantName)} · ${money(line.price)} / ${esc(line.unitName)}</div></div>
      <div class="stack" style="justify-items:end"><b>${money(line.qty * line.price)}</b><div class="qty"><button data-qty="-1" data-key="${esc(line.key)}">−</button><b>${line.qty}</b><button data-qty="1" data-key="${esc(line.key)}">+</button><button class="btn small danger" data-remove="${esc(line.key)}">×</button></div></div></div>`).join('') : '<div class="empty">ยังไม่มีสินค้าในตะกร้า</div>';
  $('cart-lines').querySelectorAll('[data-qty]').forEach(button => button.addEventListener('click', () => {
    const line = state.cart.find(x => x.key === button.dataset.key);
    if (line) { line.qty += Number(button.dataset.qty); if (line.qty <= 0) state.cart = state.cart.filter(x => x !== line); saveState(); renderCart(); }
  }));
  $('cart-lines').querySelectorAll('[data-remove]').forEach(button => button.addEventListener('click', () => {
    state.cart = state.cart.filter(x => x.key !== button.dataset.remove); saveState(); renderCart();
  }));
  updatePaymentFields();
}

function updatePaymentFields() {
  const method = $('pay-method').value;
  $('sale-customer').classList.toggle('hidden', method !== 'CREDIT');
  $('cash-received-wrap').classList.toggle('hidden', method !== 'CASH');
  const total = cartTotals($('cart-discount').value).total;
  const received = Number($('cash-received').value || 0);
  $('cash-change').textContent = `เงินทอน ${money(Math.max(0, received - total))}`;
}

// ---- จัดการสินค้าหลายรายการ ----
const picked = new Set();
let pageIds = [], filteredIds = [];

function categoryLabel(c) {
  const parent = state.categories.find(x => x.id === c.parentId);
  return parent ? `${parent.name} › ${c.name}` : c.name;
}

function productMeta(product, variant) {
  const names = state.categories.filter(c => (product.categoryIds || []).includes(c.id)).map(categoryLabel);
  const units = (variant.fractions || []).map(f => f.name);
  return [names.join(', '), product.minStockAlert ? `ขั้นต่ำ ${product.minStockAlert}` : '', units.length ? `แบ่งขาย: ${units.join(', ')}` : '']
    .filter(Boolean).map(text => ` · ${esc(text)}`).join('');
}

function updateBulkBar() {
  $('bulk-count').textContent = `เลือก ${picked.size.toLocaleString('th-TH')} สินค้า`;
  $('bulk-page').checked = pageIds.length > 0 && pageIds.every(id => picked.has(id));
}

async function applyBulk(change, newCategory = null) {
  const products = state.products.filter(p => picked.has(p.id));
  if (!products.length) throw new Error('ยังไม่ได้เลือกสินค้า');
  let count = 0;
  const touched = [];
  for (const product of products) if (change(product) !== false) { product.dirty = true; touched.push(product); count++; }
  bumpDataVersion();
  await saveState({ products: touched, categories: newCategory ? [newCategory] : [], meta: false });
  picked.clear();
  renderCategories(); renderSettings(); renderSaleProducts(); renderProducts();
  safeSync();
  alert(`แก้ไขแล้ว ${count} สินค้า${count < products.length ? ` (ข้าม ${products.length - count})` : ''}`);
}

async function openBulk(kind) {
  if (!picked.size) return alert('กรุณาติ๊กเลือกสินค้าก่อน');
  await refreshFromServer({ throttleMs: 0 }); // ดึงราคา/สต็อกล่าสุดก่อนแก้ กันข้อมูลเก่าเขียนทับ
  const options = list => list.map(c => `<option value="${esc(c.id)}">${esc(categoryLabel(c))}</option>`).join('');
  if (kind === 'category') {
    modalForm(`กลุ่ม / หมวดหมู่ (${picked.size} สินค้า)`, `
      <label class="stack">หมวดหมู่ที่มีอยู่<select class="field" name="target"><option value="">— สร้างใหม่ —</option>${options(state.categories)}</select></label>
      <label class="stack">ชื่อใหม่ (เมื่อสร้างใหม่)<input class="field" name="name"></label>
      <label class="stack">อยู่ในกลุ่ม<select class="field" name="parent"><option value="">— ไม่มี (สร้างเป็นกลุ่มหลัก) —</option>${options(state.categories.filter(c => !c.parentId))}</select></label>
      <label class="stack">วิธีจัด<select class="field" name="mode"><option value="move">ย้าย (แทนหมวดเดิม)</option><option value="add">เพิ่ม (เก็บหมวดเดิมไว้)</option></select></label>`, async form => {
      let id = form.get('target'), created = null;
      if (!id) { created = addCategory({ name: form.get('name'), parentId: form.get('parent') || null }); id = created.id; }
      await applyBulk(p => { p.categoryIds = form.get('mode') === 'add' ? [...new Set([...(p.categoryIds || []), id])] : [id]; }, created);
    });
  } else if (kind === 'min') {
    modalForm(`สต็อกขั้นต่ำ (${picked.size} สินค้า)`, '<label class="stack">จำนวนขั้นต่ำ<input class="field" name="min" type="number" min="0" step="any" required></label>', async form => {
      const min = Number(form.get('min'));
      if (!(min >= 0)) throw new Error('จำนวนไม่ถูกต้อง');
      await applyBulk(p => { p.minStockAlert = min; });
    });
  } else {
    modalForm(`เพิ่มหน่วยย่อย (${picked.size} สินค้า)`, `
      <label class="stack">ชื่อหน่วยย่อย<input class="field" name="name" required placeholder="เช่น เมตร"></label>
      <label class="stack">1 หน่วยหลัก แบ่งได้กี่หน่วยย่อย<input class="field" name="ratio" type="number" min="0" step="any" required></label>
      <label class="stack">ราคาต่อหน่วยย่อย (เว้นว่าง = ราคาหลัก ÷ จำนวน)<input class="field" name="price" type="number" min="0" step="0.01"></label>`, async form => {
      const name = String(form.get('name')).trim(), ratio = Number(form.get('ratio')), entered = String(form.get('price')).trim();
      if (!name || !(ratio > 0)) throw new Error('กรุณาระบุชื่อและจำนวนให้ถูกต้อง');
      await applyBulk(p => {
        const variant = (p.variants || []).find(v => v.active !== false);
        if (!variant || (variant.fractions || []).some(f => f.name === name)) return false;
        const price = entered ? Number(entered) : roundMoney(Number(variant.price) / ratio);
        if (!(price > 0)) return false;
        variant.fractions = [...(variant.fractions || []), { id: newId(), name, ratio, price, barcode: '' }];
      });
    });
  }
}

function initBulk() {
  $('product-table').addEventListener('change', event => {
    const id = event.target.dataset.pick;
    if (!id) return;
    event.target.checked ? picked.add(id) : picked.delete(id);
    renderProducts();
  });
  $('bulk-page').onchange = event => { pageIds.forEach(id => event.target.checked ? picked.add(id) : picked.delete(id)); renderProducts(); };
  $('bulk-all').onclick = () => { filteredIds.forEach(id => picked.add(id)); renderProducts(); };
  $('bulk-clear').onclick = () => { picked.clear(); renderProducts(); };
  document.querySelectorAll('[data-bulk]').forEach(button => button.onclick = () => openBulk(button.dataset.bulk).catch(error => alert(error.message || String(error))));
}

function renderProductFilterOptions() {
  const groupFilter = $('product-group-filter');
  const categoryFilter = $('product-category-filter');
  const groupValue = groupFilter.value;
  const categoryValue = categoryFilter.value;
  const groups = state.categories.filter(category => !category.parentId);
  groupFilter.innerHTML = '<option value="">ทุกกลุ่ม</option>' + groups.map(category =>
    `<option value="${esc(category.id)}">${esc(category.name)}</option>`
  ).join('');
  categoryFilter.innerHTML = '<option value="">ทุกหมวดหมู่</option>' + state.categories.map(category =>
    `<option value="${esc(category.id)}">${esc(categoryLabel(category))}</option>`
  ).join('');
  groupFilter.value = groups.some(category => category.id === groupValue) ? groupValue : '';
  categoryFilter.value = state.categories.some(category => category.id === categoryValue) ? categoryValue : '';
}

function isMissingPrice(value) {
  const text = String(value ?? '').trim();
  return !text || !Number.isFinite(Number(text)) || Number(text) <= 0;
}

function renderProducts() {
  renderProductFilterOptions();
  const query = ($('product-filter').value || '').trim().toLocaleLowerCase('th');
  const groupId = $('product-group-filter').value;
  const categoryId = $('product-category-filter').value;
  const priceFilter = $('product-price-filter').value;
  const costFilter = $('product-cost-filter').value;
  const imageFilter = $('product-image-filter').value;
  const groupCategoryIds = groupId ? new Set([groupId, ...state.categories.filter(category => category.parentId === groupId).map(category => category.id)]) : null;
  const rows = getVariantRows().filter(({product,variant}) =>
    (!query || [product.name,product.code,variant.barcode,variant.sku].some(x => String(x || '').toLocaleLowerCase('th').includes(query))) &&
    (!groupCategoryIds || (product.categoryIds || []).some(id => groupCategoryIds.has(id))) &&
    (!categoryId || (product.categoryIds || []).includes(categoryId)) &&
    (priceFilter !== 'missing' || isMissingPrice(variant.price)) &&
    (costFilter !== 'missing' || isMissingPrice(variant.costPrice)) &&
    (!imageFilter || (imageFilter === 'has-image' ? !!String(product.imageUrl || '').trim() : !String(product.imageUrl || '').trim()))
  );
  const pageSize = Number($('product-page-size').value || 25);
  const pageCount = Math.max(1,Math.ceil(rows.length / pageSize));
  productPage = Math.min(productPage,pageCount);
  const visible = rows.slice((productPage-1)*pageSize,productPage*pageSize);
  $('product-table').innerHTML = visible.map(({product,variant}) => `<tr><td><input type="checkbox" data-pick="${esc(product.id)}" ${picked.has(product.id) ? 'checked' : ''} style="width:22px;height:22px"></td><td><b>${esc(product.name)}</b><div class="muted">${esc(variant.name)}${productMeta(product, variant)}</div></td><td>${esc(product.code || variant.sku || variant.barcode || '-')}</td><td>${money(variant.price)}</td><td>${Number(variant.stock || 0).toLocaleString('th-TH')}</td><td><div class="row"><button class="btn small" data-edit-product="${esc(product.id)}">แก้ไข</button><button class="btn small" data-adjust-stock="${esc(variant.id)}">ปรับสต็อก</button><button class="btn small danger" data-delete-product="${esc(product.id)}">ปิดใช้</button></div></td></tr>`).join('') || '<tr><td colspan="6" class="empty">ไม่มีสินค้า</td></tr>';
  pageIds = visible.map(row => row.product.id); filteredIds = rows.map(row => row.product.id);
  updateBulkBar();
  $('product-filter-clear').disabled = !query && !groupId && !categoryId && !priceFilter && !costFilter && !imageFilter;
  $('product-page-label').textContent = `แสดง ${rows.length ? (productPage-1)*pageSize+1 : 0}-${Math.min(productPage*pageSize,rows.length)} จาก ${rows.length} รุ่นสินค้า · หน้า ${productPage}/${pageCount}`;
  $('product-page-prev').disabled = productPage <= 1;
  $('product-page-next').disabled = productPage >= pageCount;
  $('product-table').querySelectorAll('[data-edit-product]').forEach(button => button.addEventListener('click', () => editProduct(button.dataset.editProduct)));
  $('product-table').querySelectorAll('[data-delete-product]').forEach(button => button.addEventListener('click', () => deactivateProduct(button.dataset.deleteProduct)));
  $('product-table').querySelectorAll('[data-adjust-stock]').forEach(button => button.addEventListener('click', () => adjustStock(button.dataset.adjustStock)));
}

async function adjustStock(variantId) {
  const product = state.products.find(p => p.variants.some(v => v.id === variantId));
  const variant = product?.variants.find(v => v.id === variantId);
  if (!product || !variant) return;
  const mode = (prompt(`ปรับสต็อก ${product.name} (${variant.name})\nพิมพ์ ADD เพื่อเพิ่ม หรือ SET เพื่อตั้งยอดใหม่`, 'ADD') || '').toUpperCase();
  if (!['ADD','SET'].includes(mode)) return;
  const value = Number(prompt(mode === 'ADD' ? 'จำนวนที่ต้องการเพิ่ม/ลด (ใช้ค่าติดลบเพื่อลด)' : 'จำนวนคงเหลือใหม่', String(mode === 'ADD' ? 1 : variant.stock)));
  if (!Number.isFinite(value) || (mode === 'SET' && value < 0)) return alert('จำนวนสต็อกไม่ถูกต้อง');
  const reason = prompt('เหตุผลในการปรับสต็อก', 'ตรวจนับสินค้า') || 'ปรับสต็อก';
  const opRef = newId();
  variant.stock = mode === 'SET' ? value : Number(variant.stock || 0) + value;
  await enqueueOperation({ type:'adjust-stock', args:{ p_variant_id:variantId, p_mode:mode, p_value:value, p_reason:reason, p_op_ref:opRef } });
  await saveState({ products:[product], meta:false }); renderProducts(); renderSaleProducts(); await safeSync();
}

async function deactivateProduct(id) {
  const product = state.products.find(p => p.id === id);
  if (!product || !confirm(`ปิดใช้งานสินค้า “${product.name}” หรือไม่? ประวัติการขายเดิมจะยังคงอยู่`)) return;
  product.active = false; product.dirty = false; product.serverSynced = true;
  await enqueueOperation({ type:'delete-entity', args:{ p_kind:'product', p_id:id, p_note:'ปิดใช้งานจากหน้าจัดการสินค้า' } });
  bumpDataVersion();
  await saveState({ products:[product], meta:false }); renderProducts(); renderSaleProducts(); await safeSync();
}

function renderCustomers() {
  const query = ($('customer-filter').value || '').trim().toLocaleLowerCase('th');
  const rows = state.customers.filter(c => [c.name,c.phone].some(x => String(x || '').toLocaleLowerCase('th').includes(query)));
  $('customer-table').innerHTML = rows.map(c => `<tr><td><b>${esc(c.name)}</b></td><td>${esc(c.phone || '-')}</td><td>${money(c.debt)}</td><td><button class="btn small" data-customer="${esc(c.id)}">รับชำระ</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">ไม่มีข้อมูลลูกค้า</td></tr>';
  $('customer-table').querySelectorAll('[data-customer]').forEach(button => button.addEventListener('click', () => receiveCustomerPayment(button.dataset.customer)));
}

async function renderPurchasing() {
  $('supplier-table').innerHTML = state.suppliers.map(s => `<tr><td>${esc(s.name)}</td><td>${esc(s.phone || '-')}</td><td>${esc(s.address || '-')}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">ยังไม่มีผู้จำหน่าย</td></tr>';
  if (navigator.onLine) {
    try {
      const client = await getSupabase();
      const [apResult, poResult] = await Promise.all([
        client.from('accounts_payable').select('id,doc_ref,amount,credit_terms,status,created_at,supplier_id').order('created_at',{ascending:false}).limit(100),
        client.from('purchase_orders').select('id,client_ref,doc_ref,total,received_at,status').order('received_at',{ascending:false}).limit(100)
      ]);
      if (apResult.error) throw apResult.error;
      if (poResult.error) throw poResult.error;
      const pendingPayableIds = new Set((await listQueuedOperations()).filter(op => op.type === 'pay-payable').map(op => op.args.p_payable_id));
      state.payables = (apResult.data || []).map(ap => pendingPayableIds.has(ap.id) ? {...ap,status:'PAID_PENDING'} : ap);
      const supplierNames = new Map(state.suppliers.map(s => [s.id,s.name]));
      $('payables-table').innerHTML = state.payables.map(ap => `<tr><td>${esc(ap.doc_ref || ap.id.slice(0,8))}<div class="muted">${esc(supplierNames.get(ap.supplier_id) || '')}</div></td><td>${money(ap.amount)}</td><td>${Number(ap.credit_terms || 0)} วัน</td><td>${esc(ap.status)}</td><td>${ap.status === 'UNPAID' ? `<button class="btn small" data-pay-ap="${esc(ap.id)}">ชำระ</button>` : '-'}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">ไม่มีเจ้าหนี้ค้างชำระ</td></tr>';
      const serverClientRefs = new Set((poResult.data || []).map(po => po.client_ref));
      const localPending = state.purchaseHistory.filter(po => po.syncStatus === 'pending' && !serverClientRefs.has(po.clientRef));
      const purchaseRows = [...localPending.map(po => ({ doc_ref:po.docRef || po.clientRef, received_at:po.receivedAt, total:po.total, status:'รอซิงก์' })), ...(poResult.data || [])];
      $('purchase-history').innerHTML = purchaseRows.map(po => `<tr><td>${esc(po.doc_ref || po.client_ref)}</td><td>${new Date(po.received_at).toLocaleDateString('th-TH')}</td><td>${money(po.total)}</td><td>${esc(po.status)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">ยังไม่มีประวัติรับสินค้า</td></tr>';
      $('payables-table').querySelectorAll('[data-pay-ap]').forEach(button => button.addEventListener('click', () => payPayable(button.dataset.payAp)));
    } catch (error) { console.warn('[SMART-POS] purchasing data unavailable:', error.message || error); }
  } else {
    $('payables-table').innerHTML = state.payables.map(ap => `<tr><td>${esc(ap.doc_ref || ap.id)}</td><td>${money(ap.amount)}</td><td>${Number(ap.credit_terms || 0)} วัน</td><td>${esc(ap.status)}</td><td>-</td></tr>`).join('') || '<tr><td colspan="5" class="empty">ไม่มีข้อมูลเจ้าหนี้ที่บันทึกไว้</td></tr>';
    $('purchase-history').innerHTML = state.purchaseHistory.map(po => `<tr><td>${esc(po.docRef || po.clientRef)}</td><td>${new Date(po.receivedAt).toLocaleDateString('th-TH')}</td><td>${money(po.total)}</td><td>${esc(po.syncStatus)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">ยังไม่มีประวัติรับสินค้า</td></tr>';
  }
}

function addSupplierDialog() {
  modalForm('เพิ่มผู้จำหน่าย', `
    <label class="stack">ชื่อผู้จำหน่าย<input class="field" name="name" required></label>
    <label class="stack">โทรศัพท์<input class="field" name="phone"></label>
    <label class="stack">ที่อยู่<textarea class="field" name="address" rows="2"></textarea></label>`, async form => {
      const supplier = addSupplier({ name:form.get('name'), phone:form.get('phone'), address:form.get('address') });
      await saveState({ suppliers:[supplier], meta:false }); await safeSync(); await renderPurchasing();
    });
}

function receiveGoodsDialog() {
  if (!state.suppliers.length) return alert('กรุณาเพิ่มผู้จำหน่ายก่อนรับสินค้า');
  const variants = getVariantRows();
  if (!variants.length) return alert('กรุณาเพิ่มสินค้าก่อนรับสินค้าเข้า');
  modalForm('รับสินค้าเข้า', `
    <label class="stack">ผู้จำหน่าย<select class="field" name="supplier" required>${state.suppliers.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select></label>
    <div class="form-grid"><label class="stack">เลขที่เอกสาร<input class="field" name="docRef"></label><label class="stack">เครดิต (วัน)<input class="field" name="terms" type="number" min="0" value="30"></label></div>
    <label class="stack">วันรับสินค้า<input class="field" name="receivedAt" type="datetime-local" value="${new Date(Date.now() - new Date().getTimezoneOffset()*60000).toISOString().slice(0,16)}"></label>
    <div class="stack"><b>รายการสินค้า</b>${variants.map(({product,variant}) => `<div class="card stack" style="padding:10px"><label class="row"><input type="checkbox" name="variantIds" value="${esc(variant.id)}"><span class="grow"><b>${esc(product.name)}</b><span class="muted"> · ${esc(variant.name)}</span></span></label><div class="form-grid"><label class="stack">จำนวน<input class="field" name="qty_${esc(variant.id)}" type="number" min="0" step="0.0001" value="0"></label><label class="stack">ทุนต่อหน่วย<input class="field" name="cost_${esc(variant.id)}" type="number" min="0" step="0.0001" value="${Number(variant.costPrice || 0)}"></label></div></div>`).join('')}</div>
    <label class="stack">ใบส่งสินค้า / เอกสารแนบ<input class="field" name="notes" type="file" multiple accept="image/*,application/pdf"></label>`, async form => {
      const supplierId = String(form.get('supplier') || '');
      const selected = form.getAll('variantIds');
      if (!selected.length) throw new Error('กรุณาเลือกสินค้าอย่างน้อย 1 รายการ');
      const items = selected.map(variantId => {
        const found = variants.find(row => row.variant.id === variantId);
        const quantity = Number(form.get(`qty_${variantId}`)), unitCost = Number(form.get(`cost_${variantId}`));
        if (!found || !(quantity > 0) || !Number.isFinite(unitCost) || unitCost < 0) throw new Error('จำนวนหรือราคาทุนของสินค้าที่เลือกไม่ถูกต้อง');
        return { product_id:found.product.id, variant_id:variantId, quantity, unit_cost:unitCost, localProductId:found.product.id };
      });
      const clientRef = newId();
      const files = form.getAll('notes').filter(file => file && file.size > 0);
      let paths = [];
      if (files.length) {
        if (!navigator.onLine) throw new Error('แนบใบส่งสินค้าได้เมื่อออนไลน์เท่านั้น');
        const client = await getSupabase();
        for (const file of files) {
          const path = `notes/${clientRef}/${Date.now()}-${file.name.replace(/[^a-zA-Z0-9._-]/g,'_')}`;
          const { error } = await client.storage.from('delivery-notes').upload(path, file, { upsert:false, contentType:file.type || 'application/octet-stream' });
          if (error) throw error;
          paths.push(path);
        }
      }
      const args = { p_client_ref:clientRef, p_supplier_id:supplierId, p_doc_ref:String(form.get('docRef') || '').trim() || null, p_terms:Number(form.get('terms') || 0), p_received_at:new Date(form.get('receivedAt') || Date.now()).toISOString(), p_items:items.map(({product_id,variant_id,quantity,unit_cost}) => ({product_id,variant_id,quantity,unit_cost})), p_delivery_note_paths:paths };
      let total = 0;
      const touchedProducts = new Map();
      for (const item of items) {
        const product = state.products.find(p => p.id === item.product_id);
        const variant = product?.variants.find(v => v.id === item.variant_id);
        if (!variant) continue;
        const oldQty = Math.max(Number(variant.stock || 0),0), oldCost = Number(variant.costPrice || 0);
        variant.stock = Number(variant.stock || 0) + item.quantity;
        variant.costPrice = oldQty + item.quantity > 0 ? Number((((oldQty * oldCost) + (item.quantity * item.unit_cost)) / (oldQty + item.quantity)).toFixed(4)) : item.unit_cost;
        total += item.quantity * item.unit_cost;
        touchedProducts.set(product.id, product);
      }
      const purchase = { clientRef, docRef:args.p_doc_ref, receivedAt:args.p_received_at, total, syncStatus:'pending' };
      state.purchaseHistory.unshift(purchase);
      await enqueueOperation({ type:'receive-goods', args });
      await saveState({ products:[...touchedProducts.values()], purchaseHistory:[purchase], meta:false });
      renderProducts(); renderSaleProducts();
      await safeSync(); await renderPurchasing();
    });
}

async function payPayable(payableId) {
  const payable = state.payables.find(row => row.id === payableId);
  if (!payable || payable.status !== 'UNPAID') return;
  const method = (prompt('วิธีชำระ: CASH หรือ TRANSFER', 'CASH') || 'CASH').toUpperCase();
  if (!['CASH','TRANSFER'].includes(method)) return alert('วิธีชำระไม่ถูกต้อง');
  const opRef = newId(), localId = newId(), at = new Date().toISOString();
  const entry = { id:localId, operationRef:opRef, type:'AP_PAYMENT', income:0, expense:method === 'CASH' ? Number(payable.amount || 0) : 0, description:`จ่ายเจ้าหนี้ ${payable.doc_ref || payable.id}`, createdAt:at, syncStatus:'pending' };
  state.cashEntries.unshift(entry);
  payable.status = 'PAID_PENDING';
  await enqueueOperation({ type:'pay-payable', localId, args:{ p_payable_id:payableId, p_op_ref:opRef, p_payment_method:method, p_at:at } });
  await saveState({ cashEntries:[entry], payables:[payable], meta:false });
  await safeSync();
  if (navigator.onLine) await renderPurchasing();
  refreshReportsIfVisible();
}

// ---- รายงาน: โหลดเมื่อเปิดหน้า ใช้ RPC สรุปยอดรายวัน (1 คำขอ) + ประวัติบิลล่าสุด (1 คำขอ) ----
const HISTORY_PAGE = 50;
const HISTORY_SELECT = 'id,bill_number,total,subtotal,discount_amount,payment_method,created_at,status,customer_id,bill_items(id,product_id,variant_id,fraction_id,item_name,quantity,unit_price,returned_quantity)';
let historyCursor = null, historyHasMore = false, reportRequest = 0;

const reportRange = () => ({ from: todayKey(new Date(Date.now() - 13 * 86400000)), to: todayKey() });
const zeroDay = date => ({ date, bills:0, sales:0, cash_sales:0, transfer_sales:0, credit_sales:0, returns:0, cash_returns:0, transfer_returns:0, cash_in:0, cash_out:0 });

function refreshReportsIfVisible() {
  if (activePage === 'reports') renderReports().catch(error => console.warn('[SMART-POS] report refresh:', error.message || error));
}

function renderHistory() {
  const history = state.salesHistory;
  $('sales-history').innerHTML = history.length ? history.map(bill => `<tr><td>${esc(bill.bill_number)}<div class="muted">${new Date(bill.created_at).toLocaleString('th-TH')}</div></td><td>${money(bill.total)}</td><td>${esc(bill.payment_method)}</td><td>${esc(bill.status)}</td><td><button class="btn small" data-return-bill="${esc(bill.id)}" ${bill.status === 'REFUNDED' || !(bill.bill_items || []).some(item => item.id && Number(item.returned_quantity || 0) < Number(item.quantity || 0)) ? 'disabled' : ''}>คืนสินค้า</button></td></tr>`).join('') : '<tr><td colspan="5" class="empty">ยังไม่มีประวัติบิลที่บันทึกในเครื่องนี้</td></tr>';
  $('history-more').classList.toggle('hidden', !historyHasMore || !navigator.onLine);
}

async function applyFirstHistoryPage(rows) {
  const pendingReturnIds = new Set((await queueList()).filter(op => op.type === 'return').map(op => op.args.p_bill_id));
  const localById = new Map(state.salesHistory.map(row => [row.id, row]));
  state.salesHistory = rows.map(remote => {
    const local = localById.get(remote.id);
    return pendingReturnIds.has(remote.id) && local ? { ...remote, bill_items:local.bill_items } : remote;
  });
  historyCursor = rows.length ? rows[rows.length - 1].created_at : null;
  historyHasMore = rows.length === HISTORY_PAGE;
  await saveState({ salesHistory:true, meta:false });
}

async function loadMoreHistory() {
  if (!historyCursor || !navigator.onLine) return;
  const client = await getSupabase();
  const { data, error } = await client.from('bills').select(HISTORY_SELECT).order('created_at', { ascending:false }).lt('created_at', historyCursor).limit(HISTORY_PAGE);
  if (error) throw error;
  const known = new Set(state.salesHistory.map(row => row.id));
  const fresh = (data || []).filter(row => !known.has(row.id));
  state.salesHistory.push(...fresh);
  historyCursor = data?.length ? data[data.length - 1].created_at : historyCursor;
  historyHasMore = (data || []).length === HISTORY_PAGE;
  await saveState({ salesHistory:fresh, meta:false });
  renderHistory();
}

async function renderReports() {
  const requestId = ++reportRequest;
  const { from, to } = reportRange();
  const pendingBills = state.bills.filter(b => b.syncStatus === 'pending');
  const pendingCash = state.cashEntries.filter(e => e.syncStatus === 'pending');
  // รายการที่ยังค้างในเครื่อง: ส่งรหัสอ้างอิงไปให้เซิร์ฟเวอร์บอกว่ารายการไหนขึ้นไปแล้ว จะได้ไม่นับซ้ำ
  const refs = [...pendingBills.map(b => b.billNumber), ...state.pendingReturns.map(r => r.returnRef), ...pendingCash.map(e => e.operationRef)].filter(Boolean);
  let days = state.reportCache?.days || [];
  let fetchedAt = state.reportCache?.fetchedAt || null;
  let knownRefs = new Set();
  let fresh = false;
  if (navigator.onLine) {
    try {
      const client = await getSupabase();
      const [summary, history] = await Promise.all([
        client.rpc('report_summary', { p_from:from, p_to:to, p_check_refs:refs }),
        client.from('bills').select(HISTORY_SELECT).order('created_at', { ascending:false }).limit(HISTORY_PAGE)
      ]);
      if (summary.error) throw summary.error;
      days = summary.data?.days || [];
      knownRefs = new Set(summary.data?.known_refs || []);
      fetchedAt = Date.now(); fresh = true;
      state.reportCache = { from, to, days, fetchedAt };
      if (history.error) console.warn('[SMART-POS] bill history unavailable:', history.error.message || history.error);
      else await applyFirstHistoryPage(history.data || []);
      await saveState();
    } catch (error) { console.warn('[SMART-POS] report uses saved data:', error.message || error); }
  }
  if (requestId !== reportRequest) return;

  const byDate = new Map(days.map(d => [d.date, { ...zeroDay(d.date), ...d }]));
  if (!byDate.has(to)) byDate.set(to, zeroDay(to));
  const bump = (date, patch) => {
    const row = byDate.get(date);
    if (row) for (const [key, value] of Object.entries(patch)) row[key] = Number(row[key] || 0) + Number(value || 0);
  };
  for (const bill of pendingBills) if (!knownRefs.has(bill.billNumber)) {
    const total = Number(bill.total || 0);
    bump(todayKey(new Date(bill.createdAt)), { bills:1, sales:total, cash_sales:bill.method === 'CASH' ? total : 0, transfer_sales:bill.method === 'TRANSFER' ? total : 0, credit_sales:bill.method === 'CREDIT' ? total : 0, cash_in:bill.method === 'CASH' ? total : 0 });
  }
  for (const ret of state.pendingReturns) if (!knownRefs.has(ret.returnRef)) {
    const total = Number(ret.total || 0);
    bump(ret.createdAt ? todayKey(new Date(ret.createdAt)) : to, { returns:total, cash_returns:ret.method === 'CASH' ? total : 0, transfer_returns:ret.method === 'TRANSFER' ? total : 0, cash_out:ret.method === 'CASH' ? total : 0 });
  }
  for (const entry of pendingCash) if (!knownRefs.has(entry.operationRef)) {
    bump(entry.createdAt ? todayKey(new Date(entry.createdAt)) : to, { cash_in:Number(entry.income || 0), cash_out:Number(entry.expense || 0) });
  }

  const today = byDate.get(to);
  $('report-sales').textContent = money(today.sales - today.returns);
  $('report-bills').textContent = String(today.bills);
  $('report-cash').textContent = money(today.cash_sales - today.cash_returns);
  $('report-transfer').textContent = money(today.transfer_sales - today.transfer_returns);
  $('cash-in').textContent = money(today.cash_in);
  $('cash-out').textContent = money(today.cash_out);
  $('cash-net').textContent = money(today.cash_in - today.cash_out);
  $('report-source').textContent = fresh ? 'ข้อมูลล่าสุดจากเซิร์ฟเวอร์' : fetchedAt ? `ข้อมูลที่บันทึกไว้ ${new Date(fetchedAt).toLocaleString('th-TH')}` : 'ต้องออนไลน์เพื่อดูรายงาน';
  $('daily-summary').innerHTML = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)).map(d => `<tr><td>${esc(d.date)}</td><td>${d.bills}</td><td>${money(d.sales - d.returns)}</td><td>${money(d.cash_in - d.cash_out)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">ยังไม่มีข้อมูล</td></tr>';
  renderHistory();
}

function renderSettings() {
  $('prevent-negative-stock').checked = !!state.settings.preventNegativeStock;
  $('store-name').value = state.storeName || '';
  $('store-address').value = state.storeAddress || '';
  $('promptpay-id').value = state.promptPayId || '';
  const roots = state.categories.filter(c => !c.parentId);
  $('category-parent').innerHTML = '<option value="">หมวดหมู่หลัก</option>' + roots.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  $('category-list').innerHTML = state.categories.map(c => `<div class="row between card" style="padding:9px 11px"><span>${c.parentId ? '↳ ' : ''}${esc(c.icon || '📁')} ${esc(c.name)}</span><button class="btn small danger" data-del-cat="${esc(c.id)}">ลบ</button></div>`).join('') || '<div class="muted">ยังไม่มีหมวดหมู่</div>';
  $('category-list').querySelectorAll('[data-del-cat]').forEach(button => button.addEventListener('click', async () => {
    if (!confirm('ลบหมวดหมู่นี้? สินค้าจะไม่ถูกลบ')) return;
    const id = button.dataset.delCat;
    state.categories = state.categories.filter(c => c.id !== id).map(c => c.parentId === id ? {...c,parentId:null,dirty:true} : c);
    const touchedProducts = [];
    state.products.forEach(p => { if ((p.categoryIds || []).includes(id)) { p.categoryIds = p.categoryIds.filter(x => x !== id); p.dirty = true; touchedProducts.push(p); } });
    if (activeCategory === id) activeCategory = null;
    await enqueueOperation({ type:'delete-entity', args:{ p_kind:'category', p_id:id, p_note:'ลบหมวดหมู่จากหน้าตั้งค่า' } });
    bumpDataVersion();
    await saveState({ categories:true, products:touchedProducts, meta:false }); renderSettings(); renderCategories(); renderSaleProducts(); await safeSync();
  }));
  $('device-info').textContent = `รหัสอุปกรณ์: ${getDeviceId()} · SMART-POS ${APP_VERSION}`;
}

function modalForm(title, fields, onSave) {
  const root = $('modal-root');
  root.innerHTML = `<div class="modal"><form class="modal-box stack" id="data-form"><div class="row between"><h2 style="margin:0;font-size:18px">${esc(title)}</h2><button type="button" class="btn small" id="modal-close">ปิด</button></div>${fields}<div id="form-error" class="notice error hidden"></div><button class="btn primary" type="submit">บันทึก</button></form></div>`;
  $('modal-close').onclick = () => root.innerHTML = '';
  $('data-form').onsubmit = async event => {
    event.preventDefault();
    try { await onSave(new FormData(event.currentTarget)); root.innerHTML = ''; }
    catch (error) { $('form-error').textContent = error.message || String(error); $('form-error').classList.remove('hidden'); }
  };
}

async function compressImageToDataUrl(file) {
  if (!file || !/^image\//i.test(file.type || '')) throw new Error('กรุณาเลือกไฟล์รูปภาพ');
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d', { alpha:false });
    context.fillStyle = '#fff'; context.fillRect(0,0,canvas.width,canvas.height);
    context.drawImage(bitmap,0,0,canvas.width,canvas.height);
    let quality = .78, blob;
    for (let attempt=0; attempt<5; attempt++) {
      blob = await new Promise((resolve,reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('บีบอัดรูปไม่สำเร็จ')), 'image/jpeg', quality));
      if (blob.size <= 350 * 1024) break;
      quality = Math.max(.45, quality - .08);
    }
    if (blob.size > 600 * 1024) throw new Error('รูปภาพมีขนาดใหญ่เกินไป กรุณาเลือกภาพที่เล็กลง');
    return await new Promise((resolve,reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob);
    });
  } finally { bitmap.close?.(); }
}

function editProduct(id) {
  const product = state.products.find(p => p.id === id);
  const variant = product?.variants?.[0];
  if (!product || !variant) return;
  modalForm('แก้ไขสินค้า', `
    <label class="stack">ชื่อสินค้า<input class="field" name="name" required value="${esc(product.name)}"></label>
    <label class="stack">รหัสสินค้า<input class="field" name="code" value="${esc(product.code || '')}"></label>
    <label class="stack">บาร์โค้ดรุ่นหลัก<input class="field" name="barcode" value="${esc(variant.barcode || '')}"></label>
    <label class="stack">รูปสินค้า<input class="field" name="image" type="file" accept="image/*"></label>
    <div class="form-grid"><label class="stack">ราคาขาย<input class="field" name="price" type="number" min="0" step="0.01" value="${variant.price}"></label><label class="stack">ราคาทุน<input class="field" name="cost" type="number" min="0" step="0.0001" value="${variant.costPrice}"></label></div>
    <div class="notice">เพิ่มหน่วยย่อยให้รุ่นหลัก: ระบุอัตราส่วนว่าหน่วยย่อยกี่หน่วยเท่ากับ 1 หน่วยหลัก</div>
    <div class="form-grid"><label class="stack">ชื่อหน่วยย่อย<input class="field" name="fractionName" placeholder="เช่น ครึ่งชิ้น"></label><label class="stack">อัตราส่วน<input class="field" name="fractionRatio" type="number" min="0.000001" step="0.000001" placeholder="เช่น 2"></label><label class="stack">ราคาขายหน่วยย่อย<input class="field" name="fractionPrice" type="number" min="0" step="0.01" placeholder="เช่น 15"></label><label class="stack">บาร์โค้ดหน่วยย่อย<input class="field" name="fractionBarcode"></label></div>
    <div class="notice">เพิ่มรุ่นสินค้าใหม่ (ถ้ามี)</div>
    <div class="form-grid"><label class="stack">ชื่อรุ่นใหม่<input class="field" name="newVariantName"></label><label class="stack">ราคาขายรุ่นใหม่<input class="field" name="newVariantPrice" type="number" min="0" step="0.01"></label><label class="stack">ราคาทุนรุ่นใหม่<input class="field" name="newVariantCost" type="number" min="0" step="0.0001"></label><label class="stack">บาร์โค้ดรุ่นใหม่<input class="field" name="newVariantBarcode"></label></div>`, async form => {
      product.name = String(form.get('name')).trim(); product.code = String(form.get('code') || '').trim(); product.dirty = true;
      const imageFile = form.get('image');
      if (imageFile?.size) { product.imageLocalData = await compressImageToDataUrl(imageFile); product.imageUrl = product.imageLocalData; product.imageRemoteUrl = ''; }
      variant.barcode = String(form.get('barcode') || '').trim();
      variant.costPrice = Number(form.get('cost') || 0); variant.price = roundMoney(Number(form.get('price') || 0) > 0 ? form.get('price') : variant.costPrice); if (!variant.stockSeeded) variant.openingCostPrice = variant.costPrice;
      const fractionName = String(form.get('fractionName') || '').trim();
      if (fractionName) {
        const ratio = Number(form.get('fractionRatio'));
        if (!(ratio > 0)) throw new Error('อัตราส่วนหน่วยย่อยต้องมากกว่า 0');
        variant.fractions ||= [];
        variant.fractions.push({ id:newId(), name:fractionName, ratio, price:roundMoney(form.get('fractionPrice')), barcode:String(form.get('fractionBarcode') || '').trim() });
      }
      const newVariantName = String(form.get('newVariantName') || '').trim();
      if (newVariantName) {
        const price = Number(form.get('newVariantPrice'));
        if (!(price >= 0)) throw new Error('กรุณาระบุราคาขายรุ่นใหม่');
        const newCost = Number(form.get('newVariantCost') || variant.costPrice || 0);
        product.variants.push({ id:newId(), name:newVariantName, barcode:String(form.get('newVariantBarcode') || '').trim(), sku:'', price:roundMoney(price), costPrice:newCost, openingCostPrice:newCost, stock:0, openingStock:0, stockSeeded:false, active:true, fractions:[] });
      }
      bumpDataVersion();
      await saveState({ products:[product], meta:false }); renderProducts(); renderSaleProducts(); await safeSync();
    });
}

function addProductDialog() {
  modalForm('เพิ่มสินค้า', `
    <label class="stack">ชื่อสินค้า<input class="field" name="name" required></label>
    <label class="stack">รหัสสินค้า<input class="field" name="code"></label>
    <label class="stack">บาร์โค้ด<input class="field" name="barcode"></label>
    <div class="form-grid"><label class="stack">ราคาขาย<input class="field" name="price" type="number" min="0" step="0.01" placeholder="เว้นว่างเพื่อใช้ราคาทุน"></label><label class="stack">ราคาทุน<input class="field" name="cost" type="number" min="0" step="0.0001" value="0"></label><label class="stack">สต็อกเริ่มต้น<input class="field" name="stock" type="number" min="0" step="0.0001" value="0"></label><label class="stack">หน่วย / รุ่น<input class="field" name="variant" value="ปกติ"></label></div>
    <div class="stack"><b>หมวดหมู่ (เลือกได้หลายหมวด)</b><div class="form-grid">${state.categories.map(c => `<label class="row"><input type="checkbox" name="categories" value="${esc(c.id)}"> <span>${c.parentId ? '↳ ' : ''}${esc(c.name)}</span></label>`).join('')}</div></div>`, async form => {
      const product = addProduct({ name:form.get('name'), code:form.get('code'), price:form.get('price'), costPrice:form.get('cost'), stock:form.get('stock'), variantName:form.get('variant'), categoryIds:form.getAll('categories'), barcode:form.get('barcode') });
      await saveState({ products:[product], meta:false }); renderProducts(); renderSaleProducts(); await safeSync();
    });
}

function addCustomerDialog() {
  modalForm('เพิ่มลูกค้า', `
    <label class="stack">ชื่อลูกค้า<input class="field" name="name" required></label>
    <label class="stack">เบอร์โทรศัพท์<input class="field" name="phone"></label>
    <label class="stack">ที่อยู่<textarea class="field" name="address" rows="2"></textarea></label>
    <label class="stack">วงเงินเครดิต<input class="field" name="limit" type="number" min="0" step="0.01" value="50000"></label>`, async form => {
      const customer = addCustomer({ name:form.get('name'), phone:form.get('phone'), address:form.get('address'), creditLimit:form.get('limit') });
      await saveState({ customers:[customer], meta:false }); updateCustomerSelect(); renderCustomers(); await safeSync();
    });
}

function updateCustomerSelect() {
  $('sale-customer').innerHTML = '<option value="">เลือกลูกค้า</option>' + state.customers.filter(c => c.active !== false).map(c => `<option value="${esc(c.id)}">${esc(c.name)} · หนี้ ${money(c.debt)}</option>`).join('');
}

async function openSyncFailureManager() {
  const operations = (await listQueuedOperations()).filter(item => item.status === 'failed');
  if (!operations.length) {
    const status = await syncStatus();
    if (status.lastError) { alert(`ซิงก์ข้อมูลหลักไม่สำเร็จ: ${status.lastError}`); return; }
    return safeSync();
  }
  const root = $('modal-root');
  root.innerHTML = `<div class="modal"><div class="modal-box stack"><div class="row between"><b>รายการซิงก์ที่มีปัญหา</b><button class="btn small" id="sync-fail-close">ปิด</button></div><div id="sync-fail-list" class="stack"></div></div></div>`;
  $('sync-fail-close').onclick = () => root.innerHTML = '';
  const list = $('sync-fail-list');
  for (const operation of operations) {
    const row = document.createElement('div'); row.className = 'card stack';
    const title = operation.type === 'sale' ? `บิล ${operation.billNumber}` : operation.type === 'return' ? `คืนสินค้าบิล ${operation.args.p_bill_id}` : ['cash-entry','customer-payment'].includes(operation.type) ? 'รายการเงินสด / รับชำระหนี้' : 'รายการข้อมูล';
    row.innerHTML = `<b>${esc(title)}</b><div class="notice error">${esc(operation.lastError || 'ไม่ทราบสาเหตุ')}</div><div class="row"><button class="btn primary grow" data-retry="${esc(operation.id)}">ลองซิงก์ใหม่</button>${['sale','cash-entry','customer-payment','return'].includes(operation.type) ? `<button class="btn danger" data-discard="${esc(operation.id)}">ยกเลิก</button>` : ''}</div>`;
    list.appendChild(row);
  }
  list.querySelectorAll('[data-retry]').forEach(button => button.onclick = async () => {
    button.disabled = true;
    try { await retryQueuedOperation(button.dataset.retry); await safeSync(); await openSyncFailureManager(); }
    catch (error) { alert(error.message || String(error)); }
  });
  list.querySelectorAll('[data-discard]').forEach(button => button.onclick = async () => {
    const operation = operations.find(item => item.id === button.dataset.discard);
    if (!operation || !confirm('ยกเลิกรายการนี้หรือไม่? รายการจะไม่ถูกส่งไป Supabase')) return;
    const changes = { products:new Map(), customers:new Map(), salesHistory:new Map(), del:{ bills:[], cashEntries:[] } };
    const stockOf = (variantId) => {
      const product = state.products.find(p => p.variants.some(v => v.id === variantId));
      return { product, variant:product?.variants.find(v => v.id === variantId) };
    };
    if (operation.type === 'sale') {
      const bill = state.bills.find(row => row.billNumber === operation.billNumber);
      if (bill) {
        for (const item of bill.items) {
          const { product, variant } = stockOf(item.variant_id);
          const fraction = variant?.fractions?.find(f => f.id === item.fraction_id);
          if (variant) { variant.stock = Number(variant.stock || 0) + (item.fraction_id ? Number(item.quantity) / Number(fraction?.ratio || 1) : Number(item.quantity)); changes.products.set(product.id, product); }
        }
        if (bill.method === 'CREDIT' && bill.customerId) {
          const customer = state.customers.find(c => c.id === bill.customerId);
          if (customer) { customer.debt = roundMoney(Math.max(0, Number(customer.debt || 0) - bill.total)); changes.customers.set(customer.id, customer); }
        }
        state.bills = state.bills.filter(row => row !== bill);
        changes.del.bills.push(bill.id);
      }
    } else if (operation.type === 'cash-entry') {
      state.cashEntries = state.cashEntries.filter(row => row.id !== operation.localId);
      changes.del.cashEntries.push(operation.localId);
    } else if (operation.type === 'customer-payment') {
      const customer = state.customers.find(row => row.id === operation.args.p_customer_id);
      if (customer) { customer.debt = roundMoney(Number(customer.debt || 0) + Number(operation.args.p_amount || 0)); customer.dirty = true; changes.customers.set(customer.id, customer); }
      state.cashEntries = state.cashEntries.filter(row => row.id !== operation.localId);
      changes.del.cashEntries.push(operation.localId);
    } else if (operation.type === 'return') {
      state.pendingReturns = state.pendingReturns.filter(row => row.returnRef !== operation.args.p_return_ref);
      const bill = state.salesHistory.find(row => row.id === operation.args.p_bill_id);
      for (const item of operation.args.p_items || []) {
        const billItem = bill?.bill_items?.find(row => row.id === item.bill_item_id);
        if (billItem) billItem.returned_quantity = Math.max(0, Number(billItem.returned_quantity || 0) - Number(item.quantity || 0));
        const { product, variant } = stockOf(item.variant_id);
        const fraction = variant?.fractions?.find(f => f.id === item.fraction_id);
        if (variant) { variant.stock = Number(variant.stock || 0) - (item.fraction_id ? Number(item.quantity) / Number(fraction?.ratio || 1) : Number(item.quantity)); changes.products.set(product.id, product); }
      }
      if (bill) {
        if (bill.bill_items.every(item => Number(item.returned_quantity || 0) >= Number(item.quantity))) bill.status = 'COMPLETED';
        changes.salesHistory.set(bill.id, bill);
      }
    }
    await removeQueuedOperation(operation.id);
    await saveState({ products:[...changes.products.values()], customers:[...changes.customers.values()], salesHistory:[...changes.salesHistory.values()], del:changes.del });
    renderSaleProducts(); renderProducts(); renderCustomers(); refreshReportsIfVisible();
    await openSyncFailureManager();
  });
}

// ส่งรายการที่ค้างขึ้นเซิร์ฟเวอร์ (ไม่ดึงข้อมูลหลักซ้ำ: สต็อก/หนี้/ต้นทุนในเครื่องคำนวณไว้แล้วตอนบันทึก)
async function safeSync() {
  try {
    if (!navigator.onLine) return;
    const result = await flushSync();
    setNetworkState();
    const status = await syncStatus();
    if (status.failed) $('sync-now').textContent = `ผิดพลาด ${status.failed}`;
    else if (result.pending) $('sync-now').textContent = `ค้าง ${result.pending}`;
    else $('sync-now').textContent = 'ซิงก์แล้ว';
    if (result.sent > 0) { if (activePage === 'purchasing') await renderPurchasing(); refreshReportsIfVisible(); }
  } catch (error) {
    $('sync-now').textContent = 'ซิงก์ไม่สำเร็จ';
    $('sync-now').title = String(error.message || error);
    console.warn('[SMART-POS] sync deferred:', error.message || error);
  }
}

// ดึงเฉพาะข้อมูลที่เปลี่ยนจากเครื่องอื่น (ครั้งแรกบนเครื่องใหม่จะดึงทั้งหมด) เรียกถี่ ๆ ได้เพราะมีตัวหน่วงเวลา
let lastRefreshAt = 0;
async function refreshFromServer({ force = false, throttleMs = 60000 } = {}) {
  if (!navigator.onLine) return false;
  if (!force && Date.now() - lastRefreshAt < throttleMs) return false;
  lastRefreshAt = Date.now();
  try {
    const result = await pullMasterData({ force });
    if (result.changed) {
      updateCustomerSelect(); renderCategories(); renderSaleProducts();
      if (activePage === 'products') renderProducts();
      if (activePage === 'customers') renderCustomers();
    }
    return true;
  } catch (error) {
    lastRefreshAt = 0;
    $('sync-now').textContent = 'ซิงก์ไม่สำเร็จ';
    $('sync-now').title = String(error.message || error);
    console.warn('[SMART-POS] refresh deferred:', error.message || error);
    return false;
  }
}

function parseCsv(text) {
  const rows = []; let row = [], field = '', quoted = false;
  const input = String(text || '').replace(/^\uFEFF/, '');
  for (let i=0; i<input.length; i++) {
    const char = input[i], next = input[i+1];
    if (char === '"' && quoted && next === '"') { field += '"'; i++; }
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) { row.push(field); field=''; }
    else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && next === '\n') i++;
      row.push(field); field='';
      if (row.some(value => value !== '')) rows.push(row);
      row=[];
    } else field += char;
  }
  row.push(field); if (row.some(value => value !== '')) rows.push(row);
  return rows;
}

async function importProductsCsv(file) {
  const rows = parseCsv(await file.text());
  if (rows.length < 2) throw new Error('ไฟล์ CSV ไม่มีข้อมูลสินค้า');
  const headers = rows.shift().map(value => value.trim().toLocaleLowerCase('th'));
  const findIndex = (...names) => headers.findIndex(h => names.some(name => h === name.toLocaleLowerCase('th')));
  const idx = {
    name:findIndex('ชื่อสินค้า','name'), code:findIndex('รหัสสินค้า','sku','code'), variant:findIndex('รุ่น','variant'),
    barcode:findIndex('บาร์โค้ด','barcode'), price:findIndex('ราคาขาย','price'), cost:findIndex('ราคาทุน','cost'), stock:findIndex('คงเหลือ','stock')
  };
  if (idx.name < 0) throw new Error('CSV ต้องมีคอลัมน์ ชื่อสินค้า');
  const grouped = new Map();
  for (const row of rows) {
    const name = String(row[idx.name] || '').trim();
    if (!name) continue;
    const code = idx.code < 0 ? '' : String(row[idx.code] || '').trim();
    const key = `${code}::${name}`;
    if (!grouped.has(key)) grouped.set(key, { id:newId(), code, name, imageUrl:'', imageLocalData:'', imageRemoteUrl:'', minStockAlert:0, active:true, dirty:true, serverSynced:false, categoryIds:[], variants:[] });
    const product = grouped.get(key);
    const cost = idx.cost < 0 ? 0 : Number(row[idx.cost] || 0), enteredPrice = idx.price < 0 ? 0 : Number(row[idx.price] || 0), price = enteredPrice > 0 ? enteredPrice : cost, stock = idx.stock < 0 ? 0 : Number(row[idx.stock] || 0);
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(cost) || cost < 0 || !Number.isFinite(stock) || stock < 0) throw new Error(`ข้อมูลราคา/ทุน/สต็อกไม่ถูกต้อง: ${name}`);
    product.variants.push({ id:newId(), name:idx.variant < 0 ? 'ปกติ' : String(row[idx.variant] || 'ปกติ').trim(), barcode:idx.barcode < 0 ? '' : String(row[idx.barcode] || '').trim(), sku:'', price:roundMoney(price), costPrice:cost, openingCostPrice:cost, stock, openingStock:stock, stockSeeded:false, active:true, fractions:[] });
  }
  if (!grouped.size) throw new Error('ไม่พบแถวสินค้าที่ถูกต้องในไฟล์');
  const imported = [...grouped.values()];
  state.products.unshift(...imported);
  bumpDataVersion();
  await saveState({ products:imported, meta:false }); renderProducts(); renderSaleProducts();
  await safeSync();
  alert(`นำเข้าสินค้าจาก CSV แล้ว ${grouped.size} รายการสินค้า`);
}

async function downloadBackup() {
  const payload = { format:'SMART-POS-BACKUP', version:100, exportedAt:new Date().toISOString(), state:structuredClone(state), queue:await queueList() };
  const blob = new Blob([JSON.stringify(payload,null,2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href=url; link.download=`SMART-POS-backup-${todayKey()}.json`; link.click();
  URL.revokeObjectURL(url);
}

async function restoreBackup(file) {
  const backup = JSON.parse(await file.text());
  if (backup?.format !== 'SMART-POS-BACKUP' || !backup.state || !Array.isArray(backup.state.products) || !Array.isArray(backup.state.categories)) throw new Error('ไฟล์สำรองไม่ใช่รูปแบบ SMART-POS ที่รองรับ');
  if (!confirm('กู้คืนข้อมูลจากไฟล์นี้หรือไม่? ข้อมูลปัจจุบันในเครื่องจะถูกแทนที่ แต่ข้อมูลบน Supabase จะไม่ถูกลบ')) return;
  const currentOwnerId = state.ownerId;
  const restored = structuredClone(backup.state);
  Object.assign(state, restored);
  state.ownerId = currentOwnerId || restored.ownerId;
  state.categories = (state.categories || []).map(c => ({ ...c, dirty:true, serverSynced:false }));
  state.products = (state.products || []).map(p => ({ ...p, dirty:true, serverSynced:false, variants:(p.variants || []).map(v => ({ ...v, openingStock:Number(v.openingStock ?? v.stock ?? 0), openingCostPrice:Number(v.openingCostPrice ?? v.costPrice ?? 0), stockSeeded:false })) }));
  state.customers = (state.customers || []).map(c => ({ ...c, openingDebt:Number(c.openingDebt ?? c.debt ?? 0), dirty:true, serverSynced:false, debtSeeded:false }));
  state.suppliers = (state.suppliers || []).map(s => ({ ...s, dirty:true, serverSynced:false }));
  for (const name of Object.keys(TABLES)) state[name] ||= [];
  state.cart ||= []; state.heldBills ||= []; state.pendingReturns ||= [];
  state.pullCursors = {}; state.reportCache = null;
  bumpDataVersion();
  await queueClear();
  for (const operation of (backup.queue || [])) await queueAdd({ ...operation, id:undefined, status:'pending', tries:0, createdAt:Date.now() });
  await saveState({ products:true, categories:true, customers:true, suppliers:true, bills:true, salesHistory:true, cashEntries:true, purchaseHistory:true, payables:true });
  renderCategories(); renderSaleProducts(); renderProducts(); renderCustomers(); renderSettings(); renderCart(); refreshReportsIfVisible();
  await safeSync();
  alert('กู้คืนข้อมูลในเครื่องแล้ว ระบบจะซิงก์รายการที่รองรับขึ้น Supabase');
}

async function openBarcodeScanner() {
  if (!window.Html5Qrcode) return alert('โหลดระบบสแกนบาร์โค้ดไม่สำเร็จ กรุณาเชื่อมต่ออินเทอร์เน็ตแล้วลองใหม่');
  const root = $('modal-root');
  root.innerHTML = `<div class="modal"><div class="modal-box stack"><div class="row between"><b>สแกนบาร์โค้ดสินค้า</b><button class="btn small" id="scanner-close">ปิด</button></div><div id="barcode-reader" style="width:100%;min-height:250px"></div><div class="muted" style="font-size:12px">หันกล้องไปที่บาร์โค้ดสินค้า ระบบจะเพิ่มสินค้าเข้าตะกร้าให้อัตโนมัติ</div></div></div>`;
  const scanner = new Html5Qrcode('barcode-reader');
  let closed = false, found = false;
  const close = async () => {
    if (closed) return; closed = true;
    try { if (scanner.isScanning) await scanner.stop(); } catch (error) { console.warn('scanner stop:', error.message || error); }
    try { await scanner.clear(); } catch (_) {}
    root.innerHTML = '';
  };
  $('scanner-close').onclick = close;
  try {
    await scanner.start({ facingMode:'environment' }, { fps:12, qrbox:{ width:260, height:150 }, aspectRatio:1.6 }, async decoded => {
      if (found || closed) return;
      const code = String(decoded || '').trim();
      const product = state.products.find(p => p.code === code || (p.variants || []).some(v => v.barcode === code || v.sku === code || (v.fractions || []).some(f => f.barcode === code)));
      if (!product) { $('sale-note').textContent = `ไม่พบรหัสสินค้า ${code}`; return; }
      found = true;
      const variant = product.variants.find(v => v.barcode === code || v.sku === code) || product.variants.find(v => (v.fractions || []).some(f => f.barcode === code)) || product.variants[0];
      const fraction = variant?.fractions?.find(f => f.barcode === code) || null;
      if (variant) { addToCart(variant, product, fraction); await saveState(); renderCart(); animateCart(); await close(); showCart(true); }
    }, () => {});
  } catch (error) {
    await close(); alert(`เปิดกล้องไม่สำเร็จ: ${error.message || error}`);
  }
}



async function startApp() {
  const client = await getSupabase();
  const session = await getSession();
  if (!session) { $('auth-screen').classList.remove('hidden'); $('app-shell').classList.add('hidden'); return; }
  let offlineMode = false;
  const isNetworkError = message => /Failed to fetch|NetworkError|Network request failed|fetch failed|Load failed|timeout|ERR_INTERNET/i.test(message);
  if (navigator.onLine) {
    const schemaCheck = await client.rpc('pos_schema_version');
    if (schemaCheck.error) {
      if (state.ownerId && isNetworkError(String(schemaCheck.error.message || schemaCheck.error))) offlineMode = true;
      else throw schemaCheck.error;
    } else if (Number(schemaCheck.data) !== SCHEMA_VERSION) throw new Error(`เวอร์ชันฐานข้อมูลไม่ตรงกับ SMART-POS v${APP_VERSION} (ได้รับ ${schemaCheck.data} ต้องเป็น ${SCHEMA_VERSION}) กรุณารันไฟล์ PATCH ฐานข้อมูล`);
    if (!offlineMode) {
      const ownerCheck = await client.rpc('is_pos_owner');
      if (ownerCheck.error) {
        if (!state.ownerId || !isNetworkError(String(ownerCheck.error.message || ownerCheck.error))) throw ownerCheck.error;
        offlineMode = true;
      } else if (!ownerCheck.data) {
        const name = prompt('ตั้งค่าครั้งแรก: ชื่อเจ้าของร้าน');
        if (!name) throw new Error('ยังไม่ได้ตั้งค่าบัญชีเจ้าของร้าน');
        const pin = prompt('กำหนด PIN เจ้าของร้านอย่างน้อย 6 หลัก');
        if (!pin || pin.length < 6) throw new Error('PIN ต้องมีอย่างน้อย 6 หลัก');
        await bootstrapOwner(name, pin);
      }
      if (!offlineMode) {
        const owner = await client.from('app_users').select('id,name').eq('auth_user_id', session.user.id).single();
        if (owner.error) throw owner.error;
        ownerId = owner.data.id;
        state.ownerId = ownerId;
        state.ownerName = owner.data.name || '';
        await saveState();
      }
    }
    if (offlineMode) ownerId = state.ownerId;
  } else {
    if (!state.ownerId) throw new Error('อุปกรณ์นี้ยังไม่เคยเข้าสู่ระบบออนไลน์ กรุณาเชื่อมต่ออินเทอร์เน็ตและเข้าสู่ระบบครั้งแรก');
    offlineMode = true;
    ownerId = state.ownerId;
  }
  $('auth-screen').classList.add('hidden'); $('app-shell').classList.remove('hidden');
  $('store-label').textContent = state.storeName || state.ownerName || 'ระบบขายสินค้า';
  // แสดงข้อมูลในเครื่องทันที แล้วค่อยดึงส่วนที่เปลี่ยนจากเซิร์ฟเวอร์ (ไม่ต้องรอ)
  updateCustomerSelect(); renderCategories(); renderSaleProducts(); renderCart(); renderSettings();
  if (!offlineMode) {
    if (!state.products.length) $('sale-note').textContent = 'กำลังโหลดสินค้าครั้งแรก...';
    const loaded = await refreshFromServer({ throttleMs: 0 });
    $('sale-note').textContent = !loaded ? `โหลดสินค้าจากเซิร์ฟเวอร์ไม่สำเร็จ: ${$('sync-now').title || 'กรุณาตรวจอินเทอร์เน็ต'}`
      : state.products.length ? '' : 'เชื่อมต่อได้ แต่ไม่พบสินค้าในฐานข้อมูลสำหรับบัญชีนี้';
  }
  await safeSync();
  pruneSyncedBills().catch(error => console.warn('[SMART-POS] prune:', error.message || error));
}

async function holdCurrentBill() {
  if (!state.cart.length) return alert('ตะกร้ายังไม่มีสินค้า');
  state.heldBills.unshift({ id:newId(), items:structuredClone(state.cart), discount:Number($('cart-discount').value || 0), method:$('pay-method').value, customerId:$('sale-customer').value || null, createdAt:new Date().toISOString() });
  state.cart = [];
  $('cart-discount').value = '0';
  await saveState(); renderCart(); showCart(false);
  alert('พักบิลไว้ในเครื่องแล้ว');
}

async function recallHeldBill() {
  if (!state.heldBills.length) return alert('ไม่มีบิลที่พักไว้');
  if (state.cart.length && !confirm('ตะกร้าปัจจุบันมีสินค้า ต้องการแทนที่ด้วยบิลที่พักไว้หรือไม่?')) return;
  const choices = state.heldBills.map((bill,index) => `${index + 1}. ${new Date(bill.createdAt).toLocaleString('th-TH')} · ${bill.items.length} รายการ · ${money(bill.items.reduce((sum,line) => sum + line.qty * line.price,0) - bill.discount)}`).join('\n');
  const selected = Number(prompt(`เลือกบิลที่ต้องการเรียกคืน\n${choices}`, '1')) - 1;
  if (!Number.isInteger(selected) || !state.heldBills[selected]) return;
  const [bill] = state.heldBills.splice(selected,1);
  state.cart = bill.items; $('cart-discount').value = String(bill.discount || 0); $('pay-method').value = bill.method || 'CASH'; $('sale-customer').value = bill.customerId || '';
  await saveState(); renderCart(); showCart(true);
}

function printReceipt(bill, received = 0) {
  const root = $('modal-root');
  const lines = bill.items.map(item => `<div class="rline"><span>${esc(item.item_name)} × ${item.quantity}</span><b>${money(item.quantity * item.unit_price)}</b></div>`).join('');
  const methodLabel = ({ CASH:'เงินสด', TRANSFER:'โอนเงิน', CREDIT:'ขายเชื่อ' })[bill.method] || bill.method;
  const change = bill.method === 'CASH' ? Math.max(0, Number(received || 0) - bill.total) : 0;
  root.innerHTML = `<div id="receipt-print" class="hidden"><h2>${esc(state.storeName || 'SMART-POS')}</h2><div style="text-align:center;font-size:11px">${esc(state.storeAddress || '')}</div><div class="rline"><span>เลขที่</span><b>${esc(bill.billNumber)}</b></div><div class="rline"><span>วันที่</span><b>${new Date(bill.createdAt).toLocaleString('th-TH')}</b></div>${lines}<div class="rline"><span>รวม</span><b>${money(bill.subtotal)}</b></div><div class="rline"><span>ส่วนลด</span><b>${money(bill.discountAmount)}</b></div><div class="rline"><strong>ยอดสุทธิ</strong><strong>${money(bill.total)}</strong></div><div class="rline"><span>ชำระโดย</span><b>${methodLabel}</b></div>${bill.method === 'CASH' ? `<div class="rline"><span>รับเงิน</span><b>${money(received)}</b></div><div class="rline"><span>เงินทอน</span><b>${money(change)}</b></div>` : ''}${bill.method === 'TRANSFER' && state.promptPayId ? `<div class="rcenter">PromptPay: ${esc(state.promptPayId)}</div>` : ''}<div class="rcenter">ขอบคุณที่ใช้บริการ</div></div>`;
  const cleanup = () => { root.innerHTML = ''; };
window.addEventListener('afterprint', cleanup, { once: true });
setTimeout(() => { if ($('receipt-print')) cleanup(); }, 15000);
window.print();
}

async function submitSale() {
  if (!state.cart.length) return alert('กรุณาเลือกสินค้าก่อน');
  if (state.settings.preventNegativeStock) {
    for (const line of state.cart) {
      const variant = state.products.find(p => p.id === line.productId)?.variants.find(v => v.id === line.variantId);
      const required = line.fractionId ? line.qty / line.ratio : line.qty;
      if (variant && Number(variant.stock || 0) < required) return alert(`สต็อกไม่เพียงพอ: ${line.name} (คงเหลือ ${variant.stock})`);
    }
  }
  const method = $('pay-method').value;
  const customerId = $('sale-customer').value || null;
  if (method === 'CREDIT' && !customerId) return alert('การขายเชื่อต้องเลือกลูกค้า');
  const discount = Number($('cart-discount').value || 0);
  const totals = cartTotals(discount);
  if (method === 'CREDIT') { const customer = state.customers.find(c => c.id === customerId); if (customer && Number(customer.debt || 0) + totals.total > Number(customer.creditLimit || 0)) return alert('วงเงินเครดิตไม่เพียงพอ'); }
  if (method === 'CASH' && Number($('cash-received').value || 0) < totals.total) return alert('จำนวนเงินที่รับมายังไม่ครบ');
  const receivedAmount = Number($('cash-received').value || 0);
  const billNumber = `S-${todayKey().replaceAll('-','')}-${getDeviceId().slice(0,8)}-${Date.now().toString(36)}`;
  const { bill, rpcArgs, products, customers } = applyLocalSale({ billNumber, method, customerId, discount, userId:ownerId });
  await enqueueOperation({ type:'sale', billNumber, args:rpcArgs });
  await saveState({ bills:[bill], products, customers });
  renderCart(); renderSaleProducts(); showCart(false);
  if (method === 'CREDIT') updateCustomerSelect();
  $('sale-note').textContent = 'บันทึกในเครื่องแล้ว กำลังส่งข้อมูลขึ้นเซิร์ฟเวอร์';
  await safeSync();
  const status = await syncStatus();
  $('sale-note').textContent = status.failed ? `บันทึกในเครื่องแล้ว · ซิงก์ไม่สำเร็จ ${status.failed} รายการ` : status.pending ? `บันทึกในเครื่องแล้ว · รอซิงก์ ${status.pending} รายการ` : 'บันทึกและซิงก์เรียบร้อย';
  $('cash-received').value = '';
  printReceipt(bill, receivedAmount);
}

async function receiveCustomerPayment(customerId) {
  const customer = state.customers.find(c => c.id === customerId);
  if (!customer) return;
  const amount = Number(prompt(`รับชำระจาก ${customer.name}\nยอดหนี้ ${money(customer.debt)}\nจำนวนเงินที่รับ`, String(customer.debt)));
  if (!(amount > 0) || amount > customer.debt) return alert('จำนวนเงินไม่ถูกต้อง');
  const method = (prompt('วิธีรับชำระ: CASH หรือ TRANSFER', 'CASH') || 'CASH').toUpperCase();
  if (!['CASH','TRANSFER'].includes(method)) return alert('วิธีรับชำระไม่ถูกต้อง');
  const opRef = newId();
  const localId = newId();
  const at = new Date().toISOString();
  const entry = { id:localId, operationRef:opRef, type:'AR_PAYMENT', income:method === 'CASH' ? amount : 0, expense:0, description:`รับชำระหนี้ ${customer.name}`, createdAt:at, syncStatus:'pending' };
  customer.debt = roundMoney(customer.debt - amount); customer.dirty = true;
  state.cashEntries.unshift(entry);
  await enqueueOperation({ type:'customer-payment', localId, args:{ p_customer_id:customerId, p_amount:amount, p_op_ref:opRef, p_payment_method:method, p_reference:`รับชำระหนี้ ${customer.name}`, p_at:at } });
  await saveState({ customers:[customer], cashEntries:[entry], meta:false });
  renderCustomers(); updateCustomerSelect(); await safeSync();
}

async function returnBill(billId) {
  const bill = state.salesHistory.find(row => row.id === billId);
  if (!bill) return;
  const items = (bill.bill_items || []).filter(item => item.id && Number(item.returned_quantity || 0) < Number(item.quantity || 0));
  if (!items.length) return alert('บิลนี้ไม่มีรายการที่คืนได้');
  modalForm(`คืนสินค้าจากบิล ${bill.bill_number}`, items.map(item => {
    const remaining = Number(item.quantity) - Number(item.returned_quantity || 0);
    return `<div class="card stack"><div><b>${esc(item.item_name)}</b><div class="muted">ขาย ${item.quantity} · คืนแล้ว ${item.returned_quantity || 0} · คงคืนได้ ${remaining}</div></div><label class="stack">จำนวนที่คืน<input class="field" type="number" name="return_${esc(item.id)}" min="0" max="${remaining}" step="0.0001" value="0"></label></div>`;
  }).join(''), async form => {
    const returnItems = [];
    for (const item of items) {
      const quantity = Number(form.get(`return_${item.id}`) || 0);
      const remaining = Number(item.quantity) - Number(item.returned_quantity || 0);
      if (quantity < 0 || quantity > remaining) throw new Error(`จำนวนคืนไม่ถูกต้อง: ${item.item_name}`);
      if (quantity > 0) returnItems.push({ bill_item_id:item.id, variant_id:item.variant_id, fraction_id:item.fraction_id, quantity });
    }
    if (!returnItems.length) throw new Error('กรุณาระบุจำนวนสินค้าที่ต้องการคืน');
    const at = new Date().toISOString();
    const returnRef = `R-${todayKey().replaceAll('-','')}-${getDeviceId().slice(0,8)}-${Date.now().toString(36)}`;
    const args = { p_bill_id:bill.id, p_items:returnItems, p_full_return:false, p_return_ref:returnRef, p_at:at };
    const grossReturn = returnItems.reduce((sum,item) => { const source = items.find(row => row.id === item.bill_item_id); return sum + Number(source.unit_price || 0) * item.quantity; }, 0);
    const netReturn = bill.subtotal > 0 ? Number((grossReturn * Number(bill.total || 0) / Number(bill.subtotal)).toFixed(2)) : grossReturn;
    state.pendingReturns.push({ returnRef, billId:bill.id, total:netReturn, method:bill.payment_method, createdAt:at });
    const touchedProducts = new Map();
    for (const item of returnItems) {
      const billItem = items.find(row => row.id === item.bill_item_id);
      const product = state.products.find(p => p.variants.some(v => v.id === item.variant_id));
      const variant = product?.variants.find(v => v.id === item.variant_id);
      const fraction = variant?.fractions?.find(f => f.id === item.fraction_id);
      if (variant) { variant.stock = Number(variant.stock || 0) + (item.fraction_id ? item.quantity / Number(fraction?.ratio || 1) : item.quantity); touchedProducts.set(product.id, product); }
      billItem.returned_quantity = Number(billItem.returned_quantity || 0) + item.quantity;
    }
    if (items.every(item => Number(item.returned_quantity || 0) >= Number(item.quantity))) bill.status = 'REFUNDED';
    await enqueueOperation({ type:'return', args });
    await saveState({ products:[...touchedProducts.values()], salesHistory:[bill] });
    renderHistory(); renderSaleProducts();
    await safeSync();
    // บิลเชื่อ: เซิร์ฟเวอร์ลดหนี้ลูกค้าให้ ดึงเฉพาะลูกค้าที่เปลี่ยนมาอัปเดต
    if (bill.payment_method === 'CREDIT') await refreshFromServer({ throttleMs:0 });
    refreshReportsIfVisible();
    alert('บันทึกรายการคืนสินค้าแล้ว รายการจะซิงก์ไปยัง Supabase');
  });
}

async function addCashEntry() {
  modalForm('บันทึกรายรับ / รายจ่าย', `
    <label class="stack">ประเภทรายการ<select class="field" name="kind"><option value="INCOME">รายรับ</option><option value="EXPENSE">รายจ่าย</option></select></label>
    <label class="stack">จำนวนเงิน<input class="field" name="amount" type="number" min="0.01" step="0.01" required></label>
    <label class="stack">รายละเอียด<input class="field" name="description" maxlength="500" required></label>`, async form => {
      const kind = form.get('kind'), amount = roundMoney(form.get('amount')), description = String(form.get('description') || '').trim();
      if (!(amount > 0) || !description) throw new Error('กรุณาระบุจำนวนเงินและรายละเอียด');
      const id = newId(), operationRef = newId(), at = new Date().toISOString();
      const entry = { id, operationRef, type:kind, income:kind === 'INCOME' ? amount : 0, expense:kind === 'EXPENSE' ? amount : 0, description, createdAt:at, syncStatus:'pending' };
      state.cashEntries.unshift(entry);
      await enqueueOperation({ type:'cash-entry', localId:id, args:{ p_type:kind, p_income:entry.income, p_expense:entry.expense, p_description:description, p_op_ref:operationRef, p_at:at } });
      await saveState({ cashEntries:[entry], meta:false });
      await safeSync(); refreshReportsIfVisible();
    });
}


async function init() {
  await loadLocalState();
  const config = await getSupabaseConfig();
  if (config) { $('cfg-url').value = config.url; $('cfg-key').value = config.key; }
  $('save-config').onclick = async () => {
    try { await saveSupabaseConfig($('cfg-url').value, $('cfg-key').value); showMessage('บันทึกการเชื่อมต่อแล้ว กรุณาเข้าสู่ระบบ'); }
    catch (error) { showMessage(error.message, true); }
  };
  $('sign-in').onclick = async () => {
    try { await signIn($('auth-email').value, $('auth-password').value); await startApp(); }
    catch (error) { showMessage(error.message || String(error), true); }
  };
  $('sign-out').onclick = async () => { await signOut(); location.reload(); };
  document.querySelectorAll('.nav-btn').forEach(button => button.addEventListener('click', () => openPage(button.dataset.page)));
  $('sale-search').addEventListener('input', debounce(() => { salePage = 1; renderSaleProducts(); }, 200));
  $('sale-products').addEventListener('click', handleSaleGridClick);
  $('sale-categories').addEventListener('click', event => { const button = event.target.closest('[data-category]'); if (button) selectCategory(button.dataset.category); });
  $('sale-page-prev').onclick = () => changeSalePage(-1);
  $('sale-page-next').onclick = () => changeSalePage(1);
  $('sales-history').addEventListener('click', event => { const button = event.target.closest('[data-return-bill]'); if (button && !button.disabled) returnBill(button.dataset.returnBill); });
  $('history-more').onclick = () => loadMoreHistory().catch(error => alert(error.message || String(error)));
  $('product-filter').addEventListener('input', debounce(() => { productPage = 1; renderProducts(); }, 250));
  ['product-group-filter','product-category-filter','product-price-filter','product-cost-filter','product-image-filter'].forEach(id => {
    $(id).addEventListener('change', () => { productPage = 1; renderProducts(); });
  });
  $('product-filter-clear').addEventListener('click', () => {
    $('product-filter').value = '';
    ['product-group-filter','product-category-filter','product-price-filter','product-cost-filter','product-image-filter'].forEach(id => { $(id).value = ''; });
    productPage = 1;
    renderProducts();
  });
  $('product-page-size').addEventListener('change', () => { productPage = 1; renderProducts(); });
  $('product-page-prev').onclick = () => { productPage = Math.max(1,productPage-1); renderProducts(); };
  $('product-page-next').onclick = () => { productPage++; renderProducts(); };
  $('product-grid-size').onchange = () => { $('sale-products').style.setProperty('--product-cols', $('product-grid-size').value); };
  $('customer-filter').addEventListener('input', renderCustomers);
  $('cart-fab').onclick = () => showCart(true);
  $('cart-close').onclick = () => showCart(false);
  $('cart-backdrop').onclick = () => showCart(false);
  $('cart-discount').addEventListener('input', renderCart);
  $('cash-received').addEventListener('input', updatePaymentFields);
  $('pay-method').addEventListener('change', updatePaymentFields);
  $('sale-submit').onclick = () => submitSale().catch(error => alert(error.message || String(error)));
  $('hold-bill').onclick = () => holdCurrentBill();
  $('recall-bill').onclick = () => recallHeldBill();
  initBulk();
  $('image-import').onclick = () => navigator.onLine ? $('image-import-file').click() : alert('ต้องออนไลน์ก่อนนำเข้ารูป');
  $('image-import-file').onchange = async event => {
    const files = [...event.target.files]; event.target.value = '';
    if (!files.length) return;
    const root = $('modal-root');
    root.innerHTML = '<div class="modal"><div class="modal-box stack"><b>นำเข้ารูปสินค้า</b><div id="image-progress">กำลังเตรียม...</div><div class="muted">เปิดหน้านี้ค้างไว้และอย่าให้จอดับ</div></div></div>';
    try {
      await refreshFromServer({ throttleMs: 0 });
      const r = await importImages({ files, products: state.products, client: await getSupabase(),
        save: products => saveState({ products, meta: false }), progress: text => { $('image-progress').textContent = text; } });
      bumpDataVersion(); renderSaleProducts(); renderProducts();
      const report = [`สำเร็จ ${r.done} รูป · มีรูปอยู่แล้ว ${r.skipped} · จับคู่ไม่ได้ ${r.unmatched.length} · ผิดพลาด ${r.failed.length}`, ...r.failed, ...r.unmatched].join('\n');
      root.innerHTML = `<div class="modal"><div class="modal-box stack"><b>ผลการนำเข้ารูป</b><textarea class="field" rows="12" readonly>${esc(report)}</textarea><button class="btn primary" id="image-done">ปิด</button></div></div>`;
      $('image-done').onclick = () => { root.innerHTML = ''; };
    } catch (error) { root.innerHTML = ''; alert(error.message || String(error)); }
  };
  $('product-add').onclick = addProductDialog;
  $('customer-add').onclick = addCustomerDialog;
  $('supplier-add').onclick = addSupplierDialog;
  $('receive-goods').onclick = receiveGoodsDialog;
  $('category-add').onclick = async () => {
    try { const category = addCategory({ name:$('category-name').value, parentId:$('category-parent').value || null }); $('category-name').value=''; await saveState({ categories:[category], meta:false }); renderSettings(); renderCategories(); renderSaleProducts(); await safeSync(); }
    catch (error) { alert(error.message); }
  };
  $('backup-data').onclick = () => downloadBackup().catch(error => alert(error.message || String(error)));
  $('restore-data').onclick = () => $('restore-file').click();
  $('restore-file').onchange = async event => { const file=event.target.files?.[0]; if (!file) return; try { await restoreBackup(file); } catch(error) { alert(error.message || String(error)); } event.target.value=''; };
  $('prevent-negative-stock').onchange = async () => { state.settings.preventNegativeStock = $('prevent-negative-stock').checked; await saveState(); };
  $('save-store').onclick = async () => { state.storeName=$('store-name').value.trim(); state.storeAddress=$('store-address').value.trim(); state.promptPayId=$('promptpay-id').value.trim(); await saveState(); $('store-label').textContent=state.storeName || 'ระบบขายสินค้า'; alert('บันทึกข้อมูลร้านแล้ว'); };
  $('cash-entry-add').onclick = () => addCashEntry();
  $('sync-now').onclick = async () => { const status = await syncStatus(); if (status.failed) await openSyncFailureManager(); else { await safeSync(); await refreshFromServer({ throttleMs:0 }); } };
  $('full-refresh').onclick = async () => { if (!confirm('ดึงข้อมูลสินค้า/ลูกค้าทั้งหมดจากเซิร์ฟเวอร์ใหม่หรือไม่? (ใช้เมื่อข้อมูลในเครื่องไม่ตรงกับเซิร์ฟเวอร์)')) return; const ok = await refreshFromServer({ force:true, throttleMs:0 }); alert(ok ? 'ดึงข้อมูลใหม่เรียบร้อย' : 'ดึงข้อมูลไม่สำเร็จ กรุณาลองใหม่'); };
  $('product-import').onclick = () => $('product-import-file').click();
  $('product-import-file').onchange = async event => {
    const file = event.target.files?.[0]; if (!file) return;
    try { await importProductsCsv(file); } catch (error) { alert(error.message || String(error)); }
    event.target.value = '';
  };
  $('product-export').onclick = () => {
    const rows = [['ชื่อสินค้า','รหัสสินค้า','รุ่น','บาร์โค้ด','ราคาขาย','ราคาทุน','คงเหลือ'], ...getVariantRows().map(({product,variant}) => [product.name,product.code,variant.name,variant.barcode,variant.price,variant.costPrice,variant.stock])];
    const csv = '\ufeff' + rows.map(row => row.map(value => `"${String(value ?? '').replaceAll('"','""')}"`).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
    const a = document.createElement('a'); a.href=url; a.download='SMART-POS-products.csv'; a.click(); URL.revokeObjectURL(url);
  };
  $('scan-open').onclick = () => openBarcodeScanner();
  $('category-left').onclick = () => $('sale-categories').scrollBy({ left:-180, behavior:'smooth' });
  $('category-right').onclick = () => $('sale-categories').scrollBy({ left:180, behavior:'smooth' });
  $('sale-customer').addEventListener('change', updatePaymentFields);
  window.addEventListener('online', () => { setNetworkState(); safeSync().then(() => refreshFromServer()); });
  window.addEventListener('offline', setNetworkState);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && $('app-shell') && !$('app-shell').classList.contains('hidden')) safeSync().then(() => refreshFromServer()); });
  setNetworkState();
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./service-worker.js').catch(error => console.warn('Service Worker unavailable:', error));
  try { if (await getSession()) await startApp(); } catch (error) { showMessage(error.message || String(error), true); }
}

init().catch(error => { console.error(error); showMessage(error.message || String(error), true); });
