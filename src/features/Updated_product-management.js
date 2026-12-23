// ... existing code ...
export function createProductManagement({
  $, esc, money, newId, roundMoney, debounce, state, addProduct, addCategory,
  saveState, bumpDataVersion, enqueueOperation, listQueuedOperations,
  removeQueuedOperation, safeSync, refreshFromServer, renderCategories,
  renderSettings, renderSaleProducts, modalForm, getVariantRows,
  getProductGroups = () => [], saveProductGroups = () => {}
}) {
  let productPage = 1;
// ... existing code ...
  async function openBulk(kind) {
    if (!picked.size) return alert('กรุณาติ๊กเลือกสินค้าก่อน');
    await refreshFromServer({ throttleMs: 0 });
    const options = list => list.map(category => `<option value="${esc(category.id)}">${esc(categoryLabel(category))}</option>`).join('');
    if (kind === 'product-group') {
      const existingGroups = getProductGroups();
      modalForm(`สร้าง / รวมเข้ากลุ่มสินค้า (${picked.size} สินค้า)`, `
        <div class="notice">สินค้าที่อยู่ในกลุ่มเดียวกันจะถูกรวมเป็น <b>การ์ดรูปกลุ่มสินค้า</b> ในหน้าขาย เพื่อประหยัดพื้นที่หน้าจอและค้นหาง่ายขึ้น</div>
        <label class="stack">เลือกกลุ่มที่มีอยู่ (ถ้าต้องการเพิ่มเข้ากลุ่มเดิม)
          <select class="field" name="existingGroupId">
            <option value="">— สร้างกลุ่มใหม่ —</option>
            ${existingGroups.map(g => `<option value="${esc(g.id)}">${esc(g.name)} (${(g.productIds || []).length} รายการ)</option>`).join('')}
          </select>
        </label>
        <label class="stack">ชื่อกลุ่มสินค้าใหม่ (เมื่อเลือกสร้างกลุ่มใหม่)<input class="field" name="groupName" placeholder="เช่น ชุดอุปกรณ์ท่อ PVC"></label>
        <label class="stack">รูปหน้าปกกลุ่ม (ถ้ามี)<input class="field" name="groupImage" type="file" accept="image/*"></label>`, async form => {
        const existingId = String(form.get('existingGroupId') || '');
        const groupName = String(form.get('groupName') || '').trim();
        const imageFile = form.get('groupImage');
        const imageData = imageFile?.size ? await compressImageToDataUrl(imageFile) : '';
        const selectedIds = [...picked];
        const groups = getProductGroups();

        if (existingId) {
          const target = groups.find(g => g.id === existingId);
          if (!target) throw new Error('ไม่พบกลุ่มสินค้าที่เลือก');
          target.productIds = [...new Set([...(target.productIds || []), ...selectedIds])];
          if (imageData) target.imageUrl = imageData;
        } else {
          if (!groupName) throw new Error('กรุณาระบุชื่อกลุ่มสินค้าใหม่');
          groups.push({ id: newId(), name: groupName, imageUrl: imageData, productIds: selectedIds });
        }

        saveProductGroups(groups);
        picked.clear();
        renderProductGroupsBar();
        renderProducts();
        renderSaleProducts();
        alert(existingId ? `เพิ่ม ${selectedIds.length} สินค้าเข้ากลุ่มแล้ว` : `สร้างกลุ่ม "${groupName}" พร้อมสินค้า ${selectedIds.length} รายการแล้ว`);
      });
      return;
    }
    if (kind === 'stock') {
// ... existing code ...
  function renderProductGroupsBar() {
    const bar = $('product-groups-bar');
    if (!bar) return;
    const groups = getProductGroups();
    if (!groups.length) { bar.innerHTML = ''; return; }
    bar.innerHTML = `<span class="muted" style="font-size:12px">กลุ่มสินค้าหน้าขาย:</span>` +
      groups.map(g => `<span class="chip active" style="display:inline-flex;align-items:center;gap:6px">${esc(g.name)} (${(g.productIds || []).length})<button type="button" data-delete-group="${esc(g.id)}" title="ลบกลุ่มนี้" style="background:transparent;color:#991b1b;font-weight:800;padding:0 2px">×</button></span>`).join('');
  }

  function renderProducts() {
    renderProductFilterOptions();
    renderProductTableHead();
    renderProductGroupsBar();
    const query = ($('product-filter').value || '').trim().toLocaleLowerCase('th');
// ... existing code ...
    $('bulk-all').onclick = () => { filteredIds.forEach(id => picked.add(id)); renderProducts(); };
    $('bulk-clear').onclick = () => { picked.clear(); renderProducts(); };
    document.querySelectorAll('[data-bulk]').forEach(button => button.onclick = () => openBulk(button.dataset.bulk).catch(error => alert(error.message || String(error))));
    $('product-groups-bar')?.addEventListener('click', event => {
      const btn = event.target.closest('[data-delete-group]');
      if (!btn) return;
      const groups = getProductGroups();
      const target = groups.find(g => g.id === btn.dataset.deleteGroup);
      if (!target || !confirm(`ลบกลุ่ม "${target.name}" หรือไม่? (สินค้าภายในกลุ่มจะไม่ถูกลบ)`)) return;
      saveProductGroups(groups.filter(g => g.id !== target.id));
      renderProductGroupsBar();
      renderSaleProducts();
    });
    $('product-add').onclick = addProductDialog;
// ... existing code ...