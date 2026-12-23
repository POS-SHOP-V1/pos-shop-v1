-- SMART-POS: ตรวจสุขภาพฐานข้อมูล (อ่านอย่างเดียว ไม่แก้ข้อมูล) รันใน Supabase SQL Editor ได้ทุกเมื่อ
-- ผลลัพธ์ว่าง = ไม่พบปัญหา
with names as (
  select lower(btrim(regexp_replace(name,'\s+',' ','g'))) as k, count(*) as n, min(name) as sample
  from public.products where is_active group by 1 having count(*)>1
), codes as (
  select lower(btrim(barcode)) as k, count(*) as n from (
    select barcode from public.product_variants where btrim(coalesce(barcode,''))<>''
    union all select sku from public.product_variants where btrim(coalesce(sku,''))<>''
    union all select barcode from public.product_fractions where btrim(coalesce(barcode,''))<>''
  ) c group by 1 having count(*)>1
), v as (
  select p.name, x.variant_name, x.price, x.cost_price, x.stock_quantity
  from public.product_variants x join public.products p on p.id=x.product_id
  where p.is_active and x.is_active
)
select 'ชื่อสินค้าซ้ำ' as problem, sample as item, n::text||' รายการ' as detail from names
union all select 'บาร์โค้ด/SKU ซ้ำ', k, n::text||' ตำแหน่ง' from codes
union all select 'ไม่มีรุ่นที่เปิดขาย', p.name, p.id::text from public.products p
  where p.is_active and not exists(select 1 from public.product_variants x where x.product_id=p.id and x.is_active)
union all select 'ราคาขายเป็น 0', name, variant_name from v where price=0
union all select 'ขายต่ำกว่าทุน', name, variant_name||': ขาย '||price||' ทุน '||cost_price from v where price>0 and price<cost_price
union all select 'ไม่มีราคาทุน', name, variant_name from v where cost_price=0
union all select 'สต็อกติดลบ', name, variant_name||': '||stock_quantity from v where stock_quantity<0
order by 1,2;
