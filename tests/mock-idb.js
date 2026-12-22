// MOCK in-memory IndexedDB for tests
export const TABLES = { products:'id', categories:'id', customers:'id', suppliers:'id', bills:'id', salesHistory:'id', cashEntries:'id', purchaseHistory:'clientRef', payables:'id' };
export const db = { meta:{}, state:{}, queue:[], stores:Object.fromEntries(Object.keys(TABLES).map(k=>[k,new Map()])), writes:[] };
export const resetWrites = () => { db.writes = []; };
export async function stateGet(k,f=null){ return db.state[k] ?? f; }
export async function stateSet(k,v){ db.state[k]=v; return v; }
export async function stateDelete(k){ delete db.state[k]; }
export async function readAllLocal(){ const out={meta:{...db.meta}}; for (const n of Object.keys(TABLES)) out[n]=[...db.stores[n].values()].map(r=>structuredClone(r)); return out; }
export async function idbWrite(ops){
  for (const op of ops) {
    if (!(op.clear||op.put?.length||op.del?.length||(op.entries&&Object.keys(op.entries).length))) continue;
    db.writes.push({store:op.store, clear:!!op.clear, put:(op.put||[]).length, del:(op.del||[]).length});
    if (op.store==='meta') { Object.assign(db.meta, structuredClone(op.entries||{})); continue; }
    const s=db.stores[op.store]; const kp=TABLES[op.store];
    if (op.clear) s.clear();
    for (const r of op.put||[]) s.set(r[kp], structuredClone(r));
    for (const k of op.del||[]) s.delete(k);
  }
}
export async function queueAdd(o){ const i={...o,id:o.id||crypto.randomUUID(),status:'pending',tries:0,createdAt:Date.now()+db.queue.length}; db.queue.push(i); return i; }
export async function queueList(){ return [...db.queue]; }
export async function queueUpdate(i){ const k=db.queue.findIndex(x=>x.id===i.id); if(k>=0) db.queue[k]=i; return i; }
export async function queueDelete(id){ db.queue=db.queue.filter(x=>x.id!==id); }
export async function queueClear(){ db.queue=[]; }
