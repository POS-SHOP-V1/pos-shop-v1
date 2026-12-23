import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const html = readFileSync(resolve(root, 'index.html'), 'utf8');
const app = readFileSync(resolve(root, 'src/app.js'), 'utf8');
const productFeature = readFileSync(resolve(root, 'src/features/product-management.js'), 'utf8');
const reportsFeature = readFileSync(resolve(root, 'src/features/reports.js'), 'utf8');
const appSources = `${app}\n${productFeature}\n${reportsFeature}`;
const sql = readFileSync(resolve(root, 'SMART-POS-v1.0.0-FULL-INSTALL.sql'), 'utf8').toLowerCase();
const worker = readFileSync(resolve(root, 'service-worker.js'), 'utf8');

test('Every static app element referenced by app.js exists in index.html', () => {
  const refs = [...appSources.matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]);
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const dynamic = new Set([
    'modal-close','data-form','form-error','barcode-reader','scanner-close','sync-fail-close','sync-fail-list','receipt-print','image-progress','image-done','bulk-page',
    'edit-fraction-enabled','edit-fraction-fields','edit-add-subunit','edit-calculate-price','edit-product-cost','edit-product-margin','edit-product-price',
    'add-fraction-enabled','add-fraction-fields','add-subunit','add-calculate-price','add-product-cost','add-product-margin','add-product-price',
    'health-close','health-rescan','health-repair','health-result-list','health-filter',
    'health-select-duplicates','health-delete-selected','health-clear-selection'
  ]);
  const missing = [...new Set(refs)].filter(id => !ids.has(id) && !dynamic.has(id));
  assert.deepEqual(missing, []);
});

test('Product table filter controls are visible before the product table', () => {
  const productPage = html.match(/<section id="page-products"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(productPage, 'product page exists');
  for (const id of ['product-group-filter','product-category-filter','product-status-filter','product-price-filter','product-cost-filter','product-image-filter']) {
    assert.ok(productPage.includes(`id="${id}"`), `${id} is rendered on the product page`);
  }
  assert.ok(productPage.indexOf('product-filter-clear') < productPage.indexOf('id="product-table"'), 'filters appear before the table');
});

test('Product table can sort by key fields and customize visible columns', () => {
  const productPage = html.match(/<section id="page-products"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(productPage);
  for (const id of ['product-sort','product-sort-direction','product-column-options','product-table-head']) {
    assert.ok(productPage.includes(`id="${id}"`), `${id} is available on the product page`);
  }
  for (const key of ['name','code','price','stock']) {
    assert.match(productPage, new RegExp(`<option value="${key}">`), `${key} sort option is available`);
  }
  assert.match(productFeature, /rows\.sort\(/);
  assert.match(productFeature, /localStorage\.setItem\(columnStorageKey/);
  assert.match(productFeature, /data-edit-variant=/);
});

test('Alerts and sound preferences are available and cached for offline use', () => {
  for (const id of ['notifications-enabled','sound-enabled','sound-test','app-toast']) assert.ok(html.includes(`id="${id}"`), `${id} is available`);
  assert.match(app, /playSoundEffect\('price'/);
  assert.match(app, /playSoundEffect\('warning'/);
  assert.match(worker, /\.\/src\/services\/sound-effects\.js/);
});

test('Bulk product actions include stock, minimum, category, and discontinuation', () => {
  const productPage = html.match(/<section id="page-products"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(productPage);
  for (const action of ['stock','min','category','deactivate']) {
    assert.ok(productPage.includes(`data-bulk="${action}"`), `${action} bulk action is available`);
  }
  assert.match(productFeature, /stockSeeded[\s\S]*?openingStock\s*=\s*value/);
  assert.match(productFeature, /p_mode:'SET', p_value:value/);
  assert.match(productFeature, /state\.products\.flatMap\(product => \(product\.variants \|\| \[\]\)\.map/);
});

test('Add and edit subunit buttons activate fractional sale fields', () => {
  assert.match(productFeature, /\$\('add-subunit'\)\?\.addEventListener[\s\S]*?\$\('add-fraction-enabled'\)\.checked\s*=\s*true/);
  assert.match(productFeature, /\$\('edit-add-subunit'\)\?\.addEventListener[\s\S]*?\$\('edit-fraction-enabled'\)\.checked\s*=\s*true/);
  assert.match(productFeature, /กรุณาระบุชื่อหน่วยย่อย/);
  assert.match(productFeature, /เปิดสินค้าแบ่งขายเป็นหน่วยย่อย/);
});

test('Product health check offers targeted repairs and editable findings', () => {
  const productPage = html.match(/<section id="page-products"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(productPage?.includes('id="product-health-check"'));
  assert.match(productFeature, /inspectProductHealth\(state\.products\)/);
  assert.match(productFeature, /data-health-edit=/);
  assert.match(productFeature, /repairProductWhitespace\(state\.products\)/);
  assert.match(productFeature, /addMissingVariant/);
  assert.match(productFeature, /data-health-delete=/);
  assert.match(productFeature, /id="health-filter"/);
  assert.match(productFeature, /id="health-select-duplicates"/);
  assert.match(productFeature, /id="health-delete-selected"/);
  assert.match(productFeature, /deleteProductsPermanently\(\[\.\.\.selectedDuplicateProducts\]\)/);
  assert.match(productFeature, /type === 'product-code-duplicate'/);
  assert.match(productFeature, /p_kind:'product-permanent'/);
});

test('Every RPC called by the new app is declared and granted in the SQL contract', () => {
  const names = [...appSources.matchAll(/\.rpc\(['"]([a-z0-9_]+)['"]/gi)].map(match => match[1]);
  for (const name of new Set(names)) {
    assert.match(sql, new RegExp(`create or replace function public\\.${name}\\(`), `${name} declaration missing`);
    assert.match(sql, new RegExp(`grant execute on function public\\.${name}\\(`), `${name} grant missing`);
  }
});

test('PWA shell precache references files that exist', () => {
  const assetsBlock = worker.match(/const SHELL = \[([\s\S]*?)\];/);
  assert.ok(assetsBlock);
  const assets = [...assetsBlock[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
  for (const asset of assets) {
    const relative = asset === './' ? 'index.html' : asset.replace(/^\.\//, '');
    assert.ok(existsSync(resolve(root, relative)), `precache asset missing: ${asset}`);
  }
});

test('Product management is initialized as a feature module', () => {
  assert.match(app, /createProductManagement/);
  assert.match(app, /productManagement\.init\(\)/);
  assert.match(worker, /\.\/src\/features\/product-management\.js/);
  assert.match(app, /createReportsFeature/);
  assert.match(worker, /\.\/src\/features\/reports\.js/);
});

test('Clean rewrite does not load the previous monolithic HTML or legacy runtime layers', () => {
  assert.doesNotMatch(html, /index\(7\)\.html|Compatibility Bridge|Enterprise Management Repair Layer|Grouping and Table Patch|window\.showView|cycleSaleCategory/);
  assert.match(html, /src\/app\.js/);
});
