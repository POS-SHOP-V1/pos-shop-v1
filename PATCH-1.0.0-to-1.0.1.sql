-- SMART-POS PATCH 1.0.0 -> 1.0.1 (schema 100 -> 101)
-- ถอดระบบเปิดกะ/ทะเบียนเงินสดประจำวันออกทั้งหมด + รองรับดึงข้อมูลเฉพาะที่เปลี่ยน + RPC สรุปรายงาน
--
-- ก่อนรัน: สำรองฐานข้อมูล (ตาราง shifts และประวัติเงินทอนเริ่มต้น/ปิดร้านจะถูกลบถาวร)
-- ลำดับ: รันไฟล์นี้ใน Supabase SQL Editor แล้วค่อยอัปโหลดแอป 1.0.1 (แอปเวอร์ชันเก่าจะใช้งานไม่ได้หลังรัน)
-- ข้อมูลบิล/สต็อก/ลูกหนี้เดิมไม่ถูกแตะ; รายการเงินสดเดิมคงอยู่และถูกใส่ business_date ย้อนหลังให้

begin;

do $$ begin
  if public.pos_schema_version() <> 100 then
    raise exception 'ไฟล์นี้ใช้อัปเกรดจาก schema 100 เท่านั้น (ฐานข้อมูลนี้เป็น %)', public.pos_schema_version();
  end if;
end $$;

-- 1) ปิดทริกเกอร์ที่กันการแก้ไขรายการของกะที่ปิดแล้ว (ไม่งั้น backfill จะถูกข้ามเงียบ ๆ)
drop trigger if exists cash_ledger_protect_closed on public.cash_ledger;
drop trigger if exists shifts_protect_closed on public.shifts;

-- 2) cash_ledger: ผูกกับวันที่ธุรกิจแทนกะ (ย้อนหลังจากวันที่ของกะเดิม ถ้าไม่มีกะใช้วันที่สร้างตามเวลาไทย)
alter table public.cash_ledger add column business_date date;
update public.cash_ledger l set business_date = coalesce(
  (select s.business_date from public.shifts s where s.id=l.shift_id),
  (l.created_at at time zone 'Asia/Bangkok')::date);
alter table public.cash_ledger alter column business_date set not null;
alter table public.cash_ledger alter column business_date set default ((now() at time zone 'Asia/Bangkok')::date);
create index cash_ledger_business_date_idx on public.cash_ledger(business_date);

-- 3) ถอด shift_id และตาราง/ฟังก์ชันของระบบเปิดกะทั้งหมด
alter table public.bills drop column shift_id;
alter table public.returns drop column shift_id;
alter table public.cash_ledger drop column shift_id;
drop function if exists public.ensure_daily_register(numeric,text);
drop function if exists public.close_shift(uuid,numeric,text);
drop function if exists public.protect_closed_shift();
drop function if exists public.protect_closed_cash_ledger();
drop table public.shifts;
drop table if exists public.device_sessions;   -- เดิมอัปเดตโดย ensure_daily_register เท่านั้น

-- 4) ฟังก์ชันเดิมที่เปลี่ยนลายเซ็น (ไม่มี p_shift_id แล้ว) ลบของเก่าก่อนสร้างใหม่
drop function if exists public.record_cash_entry(uuid,text,numeric,numeric,text,text);
drop function if exists public.create_sale(text,uuid,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric);
drop function if exists public.process_return(uuid,jsonb,boolean,text,uuid);
drop function if exists public.receive_customer_payment(uuid,numeric,uuid,text,text,text);
drop function if exists public.pay_payable(uuid,uuid,text,text);

-- ===== v1.0.1: ไม่มีระบบเปิดกะ / ทะเบียนเงินสดประจำวันอีกต่อไป =====
-- รายการเงินสดผูกกับ "วันที่ธุรกิจ" (เขตเวลา Asia/Bangkok) ผ่านคอลัมน์ cash_ledger.business_date
-- รายการที่บันทึกตอนออฟไลน์ส่ง p_at (เวลาที่ทำรายการจริง) เพื่อให้ยอดลงวันที่ถูกต้องแม้ซิงก์ทีหลัง

create or replace function public.pos_clamp_at(p_at timestamptz) returns timestamptz
language sql stable as $$ select least(coalesce(p_at,now()),now()) $$;

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := clock_timestamp(); return new; end $$;

create or replace function public.pos_schema_version() returns integer language sql immutable as $$ select 101 $$;

create or replace function public.record_cash_entry(
 p_type text,p_income numeric,p_expense numeric,p_description text,p_op_ref text,p_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_entry public.cash_ledger%rowtype; v_actor uuid; v_at timestamptz:=public.pos_clamp_at(p_at);
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงรายการเงินสดไม่ถูกต้อง'; end if;
 if coalesce(p_income,0)<0 or coalesce(p_expense,0)<0 or (coalesce(p_income,0)=0 and coalesce(p_expense,0)=0) or (coalesce(p_income,0)>0 and coalesce(p_expense,0)>0) then raise exception 'จำนวนรายรับ/รายจ่ายไม่ถูกต้อง'; end if;
 select * into v_entry from public.cash_ledger where operation_ref=p_op_ref;
 if found then return jsonb_build_object('entry_id',v_entry.id,'duplicate',true); end if;
 select id into v_actor from public.app_users where auth_user_id=auth.uid() and is_active;
 insert into public.cash_ledger(type,income,expense,description,operation_ref,created_at,business_date)
 values(upper(coalesce(p_type,'OTHER')),coalesce(p_income,0),coalesce(p_expense,0),left(coalesce(p_description,''),500),p_op_ref,v_at,(v_at at time zone 'Asia/Bangkok')::date)
 on conflict(operation_ref) do nothing returning * into v_entry;
 if not found then select * into v_entry from public.cash_ledger where operation_ref=p_op_ref; return jsonb_build_object('entry_id',v_entry.id,'duplicate',true); end if;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values(v_actor,'OWNER','OWNER','CASH_ENTRY','cash_ledger',v_entry.id,'type='||v_entry.type||' income='||v_entry.income||' expense='||v_entry.expense);
 return jsonb_build_object('entry_id',v_entry.id,'income',v_entry.income,'expense',v_entry.expense);
end $$;

create or replace function public.create_sale(
 p_bill_number text,p_customer_id uuid,p_user_id uuid,
 p_discount_amount numeric,p_tax_amount numeric,p_payment_method text,p_items jsonb,
 p_allow_negative boolean,p_tax_mode text,p_expected_total numeric,p_sold_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 x jsonb; b_id uuid; v_id uuid; f_id uuid; q numeric; ratio numeric; deduct numeric;
 price numeric; cost numeric; before_stock numeric; sub numeric:=0; total numeric:=0; line numeric;
 method text:=upper(coalesce(p_payment_method,'CASH')); v_customer_debt numeric; v_credit_limit numeric;
 bi_id uuid; bill_item_ids jsonb:='[]'::jsonb; idx integer; stock_need jsonb:='{}'::jsonb; need_key text; need_qty numeric;
 v_actor uuid; base_cost numeric; v_old_total numeric; v_at timestamptz:=public.pos_clamp_at(p_sold_at);
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_bill_number),'')='' then raise exception 'เลขที่บิลไม่ถูกต้อง'; end if;
 select bb.id,bb.total into b_id,v_old_total from public.bills bb where bb.bill_number=p_bill_number;
 if b_id is not null then
  if p_expected_total is not null and abs(v_old_total-p_expected_total)>0.02 then raise exception 'เลขที่บิล % ซ้ำกับบิลอื่นที่มียอดไม่ตรงกัน กรุณาตรวจสอบก่อนซิงค์ใหม่',p_bill_number; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',bi.id,'index',bi.line_no-1) order by bi.line_no),'[]'::jsonb) into bill_item_ids from public.bill_items bi where bi.bill_id=b_id;
  return jsonb_build_object('bill_id',b_id,'bill_items',bill_item_ids,'duplicate',true);
 end if;
 if jsonb_typeof(coalesce(p_items,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_items,'[]'::jsonb))=0 then raise exception 'ไม่มีรายการสินค้า'; end if;
 select u.id into v_actor from public.app_users u where u.auth_user_id=auth.uid() and u.is_active;
 if method='CREDIT' then
  if p_customer_id is null then raise exception 'ขายเชื่อต้องเลือกลูกค้า'; end if;
  select c.debt,c.credit_limit into v_customer_debt,v_credit_limit from public.customers c where c.id=p_customer_id and c.is_active for update;
  if not found then raise exception 'ไม่พบลูกค้าหรือบัญชีลูกค้าถูกปิด'; end if;
 end if;
 perform 1 from public.product_variants where id in (select nullif(e->>'variant_id','')::uuid from jsonb_array_elements(p_items) e) order by id for update;
 for x in select value from jsonb_array_elements(p_items) loop
  q:=coalesce((x->>'quantity')::numeric,0); price:=coalesce((x->>'unit_price')::numeric,0);
  f_id:=nullif(x->>'fraction_id','')::uuid; v_id:=nullif(x->>'variant_id','')::uuid;
  if q<=0 or price<0 then raise exception 'จำนวนหรือราคาไม่ถูกต้อง'; end if;
  if v_id is not null then
   select stock_quantity,cost_price into before_stock,cost from public.product_variants
    where id=v_id and is_active and exists(select 1 from public.products pp where pp.id=product_variants.product_id and pp.is_active) for update;
   if not found then raise exception 'ไม่พบรุ่นสินค้า หรือรุ่น/สินค้าถูกปิดใช้งาน'; end if;
  end if;
  ratio:=1;
  if f_id is not null then
   select quantity_ratio into ratio from public.product_fractions where id=f_id and variant_id=v_id;
   if not found then raise exception 'ไม่พบหน่วยย่อย'; end if;
  end if;
  deduct:=case when f_id is null then q else q/ratio end;
  if v_id is not null then
   need_key:=v_id::text;
   stock_need:=jsonb_set(stock_need,array[need_key],to_jsonb(coalesce((stock_need->>need_key)::numeric,0)+deduct),true);
  end if;
  sub:=sub+round(q*price,2);
 end loop;
 for need_key,need_qty in select key,value::text::numeric from jsonb_each(stock_need) loop
  select stock_quantity into before_stock from public.product_variants where id=need_key::uuid for update;
  if not found then raise exception 'ไม่พบรุ่นสินค้า'; end if;
  if not p_allow_negative and before_stock<need_qty then raise exception 'สต็อกไม่เพียงพอ (รุ่น %)',need_key; end if;
 end loop;
 if coalesce(p_discount_amount,0)<0 or coalesce(p_tax_amount,0)<0 then raise exception 'ส่วนลดหรือภาษีไม่ถูกต้อง'; end if;
 total:=greatest(0,round(sub-coalesce(p_discount_amount,0)+coalesce(p_tax_amount,0),2));
 if abs(total-coalesce(p_expected_total,total))>0.02 then raise exception 'ยอดรวมไม่ตรงกับเครื่องขาย กรุณาซิงค์ใหม่'; end if;
 if method='CREDIT' and round(v_customer_debt+total,2)>v_credit_limit then raise exception 'วงเงินเครดิตไม่เพียงพอ: ยอดหนี้หลังขายจะเกินวงเงิน'; end if;
 insert into public.bills(bill_number,customer_id,user_id,subtotal,discount_amount,tax_amount,total,payment_method,tax_mode,created_at)
 values(p_bill_number,p_customer_id,v_actor,sub,coalesce(p_discount_amount,0),coalesce(p_tax_amount,0),total,method,coalesce(p_tax_mode,'NONE'),v_at)
 returning id into b_id;
 idx:=0;
 for x in select value from jsonb_array_elements(p_items) loop
  idx:=idx+1; q:=(x->>'quantity')::numeric; price:=(x->>'unit_price')::numeric;
  v_id:=nullif(x->>'variant_id','')::uuid; f_id:=nullif(x->>'fraction_id','')::uuid;
  cost:=0; ratio:=1;
  if v_id is not null then select cost_price into cost from public.product_variants where id=v_id; end if;
  if f_id is not null then select quantity_ratio into ratio from public.product_fractions where id=f_id; end if;
  base_cost:=cost;
  if f_id is not null and coalesce(ratio,0)>0 then cost:=round(cost/ratio,4); end if;
  line:=round(q*price,2);
  insert into public.bill_items(bill_id,product_id,variant_id,fraction_id,line_no,item_name,quantity,unit_price,unit_cost,line_total)
  values(b_id,nullif(x->>'product_id','')::uuid,v_id,f_id,idx,coalesce(x->>'item_name','สินค้า'),q,price,cost,line)
  returning id into bi_id;
  bill_item_ids:=bill_item_ids||jsonb_build_array(jsonb_build_object('id',bi_id,'index',idx-1));
  if v_id is not null then
   select stock_quantity into before_stock from public.product_variants where id=v_id for update;
   deduct:=case when f_id is null then q else q/ratio end;
   update public.product_variants set stock_quantity=stock_quantity-deduct,updated_at=now() where id=v_id;
   insert into public.inventory_movements(variant_id,movement_type,quantity,stock_before,stock_after,unit_cost,reference_id,reason)
   values(v_id,'SALE',-deduct,before_stock,before_stock-deduct,base_cost,b_id,'ขายสินค้า');
  end if;
 end loop;
 if method='CREDIT' then
  update public.customers set debt=debt+total,debt_seeded=true,updated_at=now() where id=p_customer_id;
  insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,bill_id,description)
  values(p_customer_id,'SALE_CREDIT',total,'SALE:'||b_id::text,b_id,'ขายเชื่อเลขที่ '||p_bill_number);
 end if;
 if method='CASH' then
  insert into public.cash_ledger(type,income,description,ref_id,created_at,business_date)
  values('SALE',total,'รับชำระบิล '||p_bill_number,b_id,v_at,(v_at at time zone 'Asia/Bangkok')::date);
 end if;
 return jsonb_build_object('bill_id',b_id,'bill_items',bill_item_ids,'total',total);
end $$;

create or replace function public.process_return(
 p_bill_id uuid,p_items jsonb,p_full_return boolean,p_return_ref text,p_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 x jsonb; r_id uuid; v_id uuid; f_id uuid; bi_id uuid; q numeric; ratio numeric;
 before_stock numeric; v_return_total numeric:=0; v_remaining numeric; v_ratio numeric; v_eff numeric; v_all_returned boolean;
 b_item public.bill_items%rowtype;
 bill_row public.bills%rowtype; customer_balance numeric; v_debt_part numeric; v_cash_part numeric;
 v_at timestamptz:=public.pos_clamp_at(p_at); v_day date:=(public.pos_clamp_at(p_at) at time zone 'Asia/Bangkok')::date;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 select * into bill_row from public.bills where id=p_bill_id for update;
 if not found then raise exception 'ไม่พบบิลต้นทาง'; end if;
 if coalesce(trim(p_return_ref),'')='' then raise exception 'เลขที่ใบคืนไม่ถูกต้อง'; end if;
 if exists(select 1 from public.returns where return_ref=p_return_ref) then
  select id into r_id from public.returns where return_ref=p_return_ref;
  return jsonb_build_object('return_id',r_id,'duplicate',true);
 end if;
 if jsonb_typeof(coalesce(p_items,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_items,'[]'::jsonb))=0 then raise exception 'ไม่มีรายการคืน'; end if;
 perform 1 from public.product_variants where id in (select nullif(e->>'variant_id','')::uuid from jsonb_array_elements(p_items) e) order by id for update;
 v_ratio:=case when bill_row.subtotal>0 and bill_row.total<bill_row.subtotal then bill_row.total/bill_row.subtotal else 1 end;
 insert into public.returns(bill_id,return_ref,created_at) values(p_bill_id,p_return_ref,v_at) returning id into r_id;
 for x in select value from jsonb_array_elements(p_items) loop
  bi_id:=nullif(x->>'bill_item_id','')::uuid;
  v_id:=nullif(x->>'variant_id','')::uuid; f_id:=nullif(x->>'fraction_id','')::uuid;
  q:=coalesce((x->>'quantity')::numeric,0);
  if q<=0 then raise exception 'จำนวนคืนไม่ถูกต้อง'; end if;
  if bi_id is not null then
   select * into b_item from public.bill_items where id=bi_id and bill_id=p_bill_id for update;
  else
   select * into b_item from public.bill_items where bill_id=p_bill_id and variant_id is not distinct from v_id and fraction_id is not distinct from f_id
    and returned_quantity<quantity order by id limit 1 for update;
   if (select count(*) from public.bill_items where bill_id=p_bill_id and variant_id is not distinct from v_id and fraction_id is not distinct from f_id and returned_quantity<quantity)>1
    then raise exception 'รายการคืนกำกวม กรุณาอัปเดตโปรแกรมเพื่อส่ง bill_item_id'; end if;
  end if;
  if not found or b_item.id is null then raise exception 'ไม่พบรายการสินค้าต้นทางในบิล'; end if;
  if b_item.returned_quantity+q>b_item.quantity then raise exception 'จำนวนคืนเกินจำนวนที่ขาย'; end if;
  if b_item.variant_id is distinct from v_id or b_item.fraction_id is distinct from f_id then raise exception 'รุ่นสินค้าหรือหน่วยย่อยไม่ตรงกับบิลต้นทาง'; end if;
  v_eff:=b_item.unit_price*v_ratio;
  ratio:=1;
  if f_id is not null then select quantity_ratio into ratio from public.product_fractions where id=f_id and variant_id=v_id; if not found then raise exception 'ไม่พบอัตราหน่วยย่อย'; end if; end if;
  if v_id is not null then
   select stock_quantity into before_stock from public.product_variants where id=v_id for update;
   update public.product_variants set stock_quantity=stock_quantity+(case when f_id is null then q else q/ratio end),updated_at=now() where id=v_id;
   insert into public.inventory_movements(variant_id,movement_type,quantity,stock_before,stock_after,unit_cost,reference_id,reason)
   values(v_id,'RETURN',case when f_id is null then q else q/ratio end,before_stock,before_stock+(case when f_id is null then q else q/ratio end),round(b_item.unit_cost*ratio,4),r_id,'คืนสินค้า');
  end if;
  update public.bill_items set returned_quantity=returned_quantity+q where id=b_item.id;
  insert into public.return_items(return_id,bill_item_id,variant_id,fraction_id,quantity,unit_price)
  values(r_id,b_item.id,v_id,f_id,q,round(v_eff,2));
  v_return_total:=v_return_total+q*v_eff;
 end loop;
 v_all_returned:=not exists(select 1 from public.bill_items where bill_id=p_bill_id and returned_quantity<quantity);
 if p_full_return and not v_all_returned then
  raise exception 'เลือกคืนไม่ครบทุกจำนวน แต่ระบุว่าเป็นการคืนเต็มบิล';
 end if;
 v_return_total:=round(v_return_total,2);
 v_remaining:=round(bill_row.total-coalesce((select sum(rr.total) from public.returns rr where rr.bill_id=p_bill_id and rr.id<>r_id),0),2);
 if v_return_total>v_remaining+0.02 then raise exception 'ยอดคืนสะสมเกินยอดสุทธิของบิล'; end if;
 if v_return_total>v_remaining then v_return_total:=v_remaining; end if;
 if v_all_returned and abs(v_return_total-v_remaining)<=0.05 then v_return_total:=v_remaining; end if;
 update public.returns set total=v_return_total where id=r_id;
 if bill_row.payment_method='CREDIT' and bill_row.customer_id is not null then
  select debt into customer_balance from public.customers where id=bill_row.customer_id for update;
  if not found then raise exception 'ไม่พบบัญชีลูกหนี้ของบิล'; end if;
  v_debt_part:=round(least(customer_balance,v_return_total),2);
  v_cash_part:=round(v_return_total-v_debt_part,2);
  if v_debt_part>0 then
   update public.customers set debt=greatest(0,debt-v_debt_part),updated_at=now() where id=bill_row.customer_id;
   insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,bill_id,description)
   values(bill_row.customer_id,'RETURN_CREDIT',-v_debt_part,'RETURN:'||r_id::text,p_bill_id,'ลดหนี้จากการคืนสินค้า');
  end if;
  if v_cash_part>0.005 then
   insert into public.cash_ledger(type,expense,description,ref_id,created_at,business_date)
   values('REFUND',v_cash_part,'คืนเงินสดส่วนที่ชำระหนี้แล้ว',r_id,v_at,v_day);
  end if;
 elsif bill_row.payment_method='CASH' then
  insert into public.cash_ledger(type,expense,description,ref_id,created_at,business_date)
  values('REFUND',v_return_total,'คืนเงินสดอ้างอิงบิล',r_id,v_at,v_day);
 end if;
 if p_full_return or v_all_returned then update public.bills set status='REFUNDED' where id=p_bill_id; end if;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','RETURN','bills',p_bill_id,'ref='||p_return_ref||' total='||v_return_total);
 return jsonb_build_object('return_id',r_id,'total',v_return_total,'fully_returned',v_all_returned);
end $$;

create or replace function public.receive_customer_payment(
 p_customer_id uuid,p_amount numeric,p_op_ref text,p_payment_method text,p_reference text,p_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_id uuid; current_debt numeric; method text:=upper(coalesce(p_payment_method,'CASH')); v_at timestamptz:=public.pos_clamp_at(p_at);
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if p_amount is null or p_amount<=0 then raise exception 'ยอดรับชำระต้องมากกว่า 0'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงรับชำระไม่ถูกต้อง'; end if;
 if exists(select 1 from public.customer_ledger where reference_key='PAYMENT:'||p_op_ref) then
  return jsonb_build_object('duplicate',true);
 end if;
 select debt into current_debt from public.customers where id=p_customer_id for update;
 if not found then raise exception 'ไม่พบลูกค้า'; end if;
 if p_amount>current_debt+0.01 then raise exception 'ยอดรับชำระเกินยอดหนี้คงเหลือ'; end if;
 update public.customers set debt=greatest(0,debt-p_amount),debt_seeded=true,updated_at=now() where id=p_customer_id;
 insert into public.customer_ledger(customer_id,entry_type,amount,reference_key,description)
 values(p_customer_id,'PAYMENT',-round(p_amount,2),'PAYMENT:'||p_op_ref,coalesce(p_reference,'รับชำระหนี้'));
 if method='CASH' then
  insert into public.cash_ledger(type,income,description,ref_id,operation_ref,created_at,business_date)
  values('AR_PAYMENT',p_amount,'รับชำระหนี้: '||coalesce(p_reference,p_op_ref),p_customer_id,p_op_ref,v_at,(v_at at time zone 'Asia/Bangkok')::date)
  returning id into v_id;
 end if;
 return jsonb_build_object('ledger_id',v_id,'remaining_debt',(select debt from public.customers where id=p_customer_id));
end $$;

create or replace function public.pay_payable(p_payable_id uuid,p_op_ref text,p_payment_method text,p_at timestamptz default null) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare ap public.accounts_payable%rowtype; method text:=upper(coalesce(p_payment_method,'CASH')); v_id uuid; v_at timestamptz:=public.pos_clamp_at(p_at);
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if coalesce(trim(p_op_ref),'')='' then raise exception 'รหัสอ้างอิงการจ่ายเจ้าหนี้ไม่ถูกต้อง'; end if;
 select * into ap from public.accounts_payable where id=p_payable_id for update;
 if not found then raise exception 'ไม่พบรายการเจ้าหนี้'; end if;
 if ap.status='PAID' then return jsonb_build_object('duplicate',true,'payable_id',ap.id); end if;
 if method='CASH' then
  insert into public.cash_ledger(type,expense,description,ref_id,operation_ref,created_at,business_date)
  values('AP_PAYMENT',ap.amount,'จ่ายเจ้าหนี้ '||coalesce(ap.doc_ref,p_op_ref),ap.id,p_op_ref,v_at,(v_at at time zone 'Asia/Bangkok')::date) returning id into v_id;
 end if;
 update public.accounts_payable set status='PAID',paid_at=v_at where id=ap.id;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail)
 values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','PAY_PAYABLE','accounts_payable',ap.id,'method='||method||' ref='||p_op_ref);
 return jsonb_build_object('payable_id',ap.id,'amount',ap.amount,'cash_ledger_id',v_id);
end $$;

create or replace function public.delete_entity(p_kind text,p_id uuid,p_note text) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
begin if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 case lower(p_kind)
 when 'product' then update public.products set is_active=false,updated_at=now() where id=p_id;
 when 'customer' then
  if exists(select 1 from public.customers where id=p_id and debt>0) then raise exception 'ลูกค้ารายนี้ยังมียอดหนี้ค้างชำระ ต้องรับชำระให้ครบก่อนจึงจะปิดใช้งานได้'; end if;
  update public.customers set is_active=false,updated_at=now() where id=p_id;
 when 'supplier' then
  begin delete from public.suppliers where id=p_id;
  exception when foreign_key_violation then raise exception 'ซัพพลายเออร์นี้มีประวัติรับสินค้า/เจ้าหนี้ ลบไม่ได้';
  end;
 when 'category' then
  -- ให้เครื่องอื่นรู้ว่าสินค้าเหล่านี้เปลี่ยน (ดึงแบบเฉพาะที่เปลี่ยนจะได้ลิงก์หมวดหมู่ใหม่)
  update public.products set updated_at=now() where id in (select product_id from public.product_categories where category_id=p_id);
  delete from public.categories where id=p_id;
 when 'variant' then update public.product_variants set is_active=false where id=p_id;
 else raise exception 'ประเภทข้อมูลนี้ไม่อนุญาตให้ลบ: %',p_kind;
 end case;
 insert into public.audit_logs(actor_app_user_id,actor_name,actor_role,action,entity,entity_id,detail) values((select u.id from public.app_users u where u.auth_user_id=auth.uid()),'OWNER','OWNER','DELETE',lower(p_kind),p_id,p_note);
 return jsonb_build_object('deleted',true);
end $$;

-- สรุปยอดรายวันจากเซิร์ฟเวอร์ (หน้ารายงานเรียกครั้งเดียวตอนเปิดหน้า)
-- p_check_refs = รหัสอ้างอิงของรายการที่ยังค้างในเครื่อง; ส่งกลับ known_refs = รายการที่ขึ้นเซิร์ฟเวอร์แล้ว (กันนับซ้ำ)
create or replace function public.report_summary(p_from date,p_to date,p_check_refs text[] default '{}')
returns jsonb language plpgsql stable security definer set search_path=public,pg_temp as $$
declare v_from timestamptz; v_to timestamptz; v_days jsonb; v_known jsonb;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 if p_from is null or p_to is null or p_to<p_from or p_to-p_from>400 then raise exception 'ช่วงวันที่ไม่ถูกต้อง'; end if;
 v_from:=p_from::timestamp at time zone 'Asia/Bangkok';
 v_to:=(p_to+1)::timestamp at time zone 'Asia/Bangkok';
 with d as (select (p_from+n) as day from generate_series(0,p_to-p_from) n),
 bs as (
  select (created_at at time zone 'Asia/Bangkok')::date as day, count(*) as n, sum(total) as sales,
   coalesce(sum(total) filter (where payment_method='CASH'),0) as cash_sales,
   coalesce(sum(total) filter (where payment_method='TRANSFER'),0) as transfer_sales,
   coalesce(sum(total) filter (where payment_method='CREDIT'),0) as credit_sales
  from public.bills where created_at>=v_from and created_at<v_to group by 1),
 rt as (
  select (r.created_at at time zone 'Asia/Bangkok')::date as day, sum(r.total) as total,
   coalesce(sum(r.total) filter (where b.payment_method='CASH'),0) as cash_returns,
   coalesce(sum(r.total) filter (where b.payment_method='TRANSFER'),0) as transfer_returns
  from public.returns r join public.bills b on b.id=r.bill_id where r.created_at>=v_from and r.created_at<v_to group by 1),
 cl as (
  select business_date as day, sum(income) as cash_in, sum(expense) as cash_out
  from public.cash_ledger where business_date between p_from and p_to group by 1)
 select coalesce(jsonb_agg(jsonb_build_object(
   'date',d.day,'bills',coalesce(bs.n,0),'sales',coalesce(bs.sales,0),
   'cash_sales',coalesce(bs.cash_sales,0),'transfer_sales',coalesce(bs.transfer_sales,0),'credit_sales',coalesce(bs.credit_sales,0),
   'returns',coalesce(rt.total,0),'cash_returns',coalesce(rt.cash_returns,0),'transfer_returns',coalesce(rt.transfer_returns,0),
   'cash_in',coalesce(cl.cash_in,0),'cash_out',coalesce(cl.cash_out,0)) order by d.day desc),'[]'::jsonb)
 into v_days from d left join bs using(day) left join rt using(day) left join cl using(day);
 select coalesce(jsonb_agg(ref),'[]'::jsonb) into v_known from (
  select bill_number as ref from public.bills where bill_number=any(coalesce(p_check_refs,'{}'))
  union all select return_ref from public.returns where return_ref=any(coalesce(p_check_refs,'{}'))
  union all select operation_ref from public.cash_ledger where operation_ref=any(coalesce(p_check_refs,'{}'))) q;
 return jsonb_build_object('days',v_days,'known_refs',v_known);
end $$;

-- ผูกหมวดหมู่ให้สินค้าแบบ atomic: ลบของเดิมแล้วใส่ชุดใหม่ในทรานแซกชันเดียว (ผิดพลาดกลางทางจะย้อนทั้งหมด)
create or replace function public.replace_product_links(p_product_ids uuid[],p_links jsonb)
returns integer language plpgsql security definer set search_path=public,pg_temp as $$
declare n integer:=0;
begin
 if not public.is_pos_owner() then raise exception 'ไม่มีสิทธิ์'; end if;
 delete from public.product_categories where product_id=any(coalesce(p_product_ids,'{}'::uuid[]));
 insert into public.product_categories(product_id,category_id)
  select (e->>'product_id')::uuid,(e->>'category_id')::uuid from jsonb_array_elements(coalesce(p_links,'[]'::jsonb)) e
  where (e->>'product_id')::uuid=any(coalesce(p_product_ids,'{}'::uuid[]))
  on conflict do nothing;
 get diagnostics n=row_count;
 update public.products set updated_at=now() where id=any(coalesce(p_product_ids,'{}'::uuid[]));
 return n;
end $$;

-- updated_at ขยับทุกครั้งที่แถวเปลี่ยน (ใช้ให้แอปดึงเฉพาะส่วนที่เปลี่ยน)
create index if not exists products_updated_at_idx on public.products(updated_at);
create index if not exists product_variants_updated_at_idx on public.product_variants(updated_at);
create index if not exists customers_updated_at_idx on public.customers(updated_at);
create trigger products_touch before insert or update on public.products for each row execute function public.touch_updated_at();
create trigger product_variants_touch before insert or update on public.product_variants for each row execute function public.touch_updated_at();
create trigger customers_touch before insert or update on public.customers for each row execute function public.touch_updated_at();

revoke execute on function public.pos_clamp_at(timestamptz) from public,anon;
revoke execute on function public.touch_updated_at() from public,anon;
revoke execute on function public.record_cash_entry(text,numeric,numeric,text,text,timestamptz) from public,anon;
revoke execute on function public.create_sale(text,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric,timestamptz) from public,anon;
revoke execute on function public.process_return(uuid,jsonb,boolean,text,timestamptz) from public,anon;
revoke execute on function public.receive_customer_payment(uuid,numeric,text,text,text,timestamptz) from public,anon;
revoke execute on function public.pay_payable(uuid,text,text,timestamptz) from public,anon;
revoke execute on function public.report_summary(date,date,text[]) from public,anon;
revoke execute on function public.replace_product_links(uuid[],jsonb) from public,anon;
grant execute on function public.replace_product_links(uuid[],jsonb) to authenticated;
grant execute on function public.record_cash_entry(text,numeric,numeric,text,text,timestamptz) to authenticated;
grant execute on function public.create_sale(text,uuid,uuid,numeric,numeric,text,jsonb,boolean,text,numeric,timestamptz) to authenticated;
grant execute on function public.process_return(uuid,jsonb,boolean,text,timestamptz) to authenticated;
grant execute on function public.receive_customer_payment(uuid,numeric,text,text,text,timestamptz) to authenticated;
grant execute on function public.pay_payable(uuid,text,text,timestamptz) to authenticated;
grant execute on function public.report_summary(date,date,text[]) to authenticated;

commit;

-- เสร็จแล้ว: ตรวจด้วย  select public.pos_schema_version();  ต้องได้ 101
