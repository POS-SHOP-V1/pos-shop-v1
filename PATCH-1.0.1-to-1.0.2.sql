-- SMART-POS PATCH 1.0.1 -> 1.0.2 (schema 101 -> 102)
-- ลบสินค้าออกจากฐานข้อมูลจริง พร้อมเก็บ tombstone ให้ทุกเครื่องลบข้อมูลในเครื่องตาม
-- สำรองฐานข้อมูลก่อนรัน; ประวัติการขาย/รับสินค้า/คืนสินค้าและเคลื่อนไหวสต็อกจะถูกเก็บไว้โดยตัดการอ้างอิงสินค้า

begin;

do $$ begin
  if public.pos_schema_version() <> 101 then
    raise exception 'ไฟล์นี้ใช้อัปเกรดจาก schema 101 เท่านั้น (ฐานข้อมูลนี้เป็น %)', public.pos_schema_version();
  end if;
end $$;

create table public.product_deletions(
  product_id uuid primary key,
  updated_at timestamptz not null default now()
);
alter table public.product_deletions enable row level security;
create policy owner_select on public.product_deletions for select to authenticated using ((select public.is_pos_owner()));
grant select on public.product_deletions to authenticated;

-- เก็บประวัติการเคลื่อนไหวไว้ แม้ลบรุ่นสินค้าที่ถูกอ้างอิง
alter table public.inventory_movements alter column variant_id drop not null;

create or replace function public.delete_entity(p_kind text,p_id uuid,p_note text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_deleted boolean:=false;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 case lower(p_kind)
 when 'product' then update public.products set is_active=false,updated_at=now() where id=p_id;
 when 'product-permanent' then
  if exists(select 1 from public.products where id=p_id) then
   insert into public.product_deletions(product_id,updated_at) values(p_id,now())
    on conflict(product_id) do update set updated_at=excluded.updated_at;
   update public.bill_items set product_id=null,variant_id=null,fraction_id=null
    where product_id=p_id or variant_id in(select id from public.product_variants where product_id=p_id);
   update public.purchase_order_items set product_id=null,variant_id=null
    where product_id=p_id or variant_id in(select id from public.product_variants where product_id=p_id);
   update public.return_items set variant_id=null,fraction_id=null
    where variant_id in(select id from public.product_variants where product_id=p_id);
   update public.inventory_movements set variant_id=null
    where variant_id in(select id from public.product_variants where product_id=p_id);
   delete from public.products where id=p_id;
   v_deleted:=true;
  elsif not exists(select 1 from public.product_deletions where product_id=p_id) then
   raise exception 'ไม่พบสินค้าในฐานข้อมูล';
  end if;
 when 'customer' then
  if exists(select 1 from public.customers where id=p_id and debt>0) then raise exception 'ลูกค้ารายนี้ยังมียอดหนี้ค้างชำระ ต้องรับชำระให้ครบก่อนจึงจะปิดใช้งานได้'; end if;
  update public.customers set is_active=false,updated_at=now() where id=p_id;
 when 'supplier' then
  begin delete from public.suppliers where id=p_id;
  exception when foreign_key_violation then raise exception 'ซัพพลายเออร์นี้มีประวัติรับสินค้า/เจ้าหนี้ ลบไม่ได้';
  end;
 when 'category' then
  update public.products set updated_at=now() where id in (select product_id from public.product_categories where category_id=p_id);
  delete from public.categories where id=p_id;
 when 'variant' then update public.product_variants set is_active=false where id=p_id;
 else raise exception 'ประเภทข้อมูลนี้ไม่อนุญาตให้ลบ: %',p_kind;
 end case;
 if v_deleted or lower(p_kind)<>'product-permanent' then
  insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
   values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','DELETE',lower(p_kind),p_id,p_note);
 end if;
 return jsonb_build_object('deleted',true);
end $$;

create or replace function public.pos_schema_version() returns integer language sql immutable as $$ select 102 $$;

commit;

-- เสร็จแล้ว: ตรวจด้วย select public.pos_schema_version(); ต้องได้ 102
