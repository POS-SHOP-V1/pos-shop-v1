// MOCK supabase client emulating PostgREST (max 1000 rows per request)
export const upsertLog=[];
export const server = { tables:{}, requests:[], cap:1000 };
function builder(table){
  const q={ table, filters:[], orders:[], from:0, to:null, count:null };
  const b={
    upsert(rows){ upsertLog.push({table,rows:rows.length}); return Promise.resolve({error:null}); },
    select(cols,opts){ q.count=opts?.count||null; return b; },
    gte(c,v){ q.filters.push(r=>String(r[c])>=String(v)); q.desc?.push(`gte ${c}`); return b; },
    in(c,arr){ const s=new Set(arr); q.filters.push(r=>s.has(r[c])); return b; },
    order(c){ q.orders.push(c); return b; },
    range(a,z){ q.from=a; q.to=z; return b; },
    then(res,rej){
      try {
        let rows=(server.tables[table]||[]).filter(r=>q.filters.every(f=>f(r)));
        rows=[...rows].sort((x,y)=>{ for(const c of q.orders){ if(x[c]<y[c]) return -1; if(x[c]>y[c]) return 1; } return 0; });
        const total=rows.length;
        const want=q.to===null?total:q.to-q.from+1;
        const page=rows.slice(q.from,q.from+Math.min(want,server.cap));
        server.requests.push({table,from:q.from,returned:page.length});
        res({data:page.map(r=>structuredClone(r)),error:null,count:q.count?total:null});
      } catch(e){ rej(e); }
    }
  };
  return b;
}
export const rpcLog=[]; export const rpcFail={};
export const mockClient={ from:builder, rpc:async(name,args)=>{ rpcLog.push({name,args}); if(rpcFail[name]) return {data:null,error:{message:rpcFail[name]}}; const data = name==='create_sale'?{bill_id:'srv-1',bill_items:[{index:0,id:'bi-1'}]}:name==='replace_product_links'?args.p_links.length:{}; return {data,error:null}; }, storage:{from:()=>({upload:async()=>({error:null}),getPublicUrl:()=>({data:{publicUrl:'x'}})})} };
export async function getSupabase(){ return mockClient; }
export async function getSupabaseConfig(){ return null; }
export async function saveSupabaseConfig(){ }
export async function getSession(){ return null; }
export async function signIn(){ } export async function signOut(){ } export async function bootstrapOwner(){ }
