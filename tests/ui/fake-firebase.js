/* In-memory FAKE of the Firebase compat SDK (subset) — for UI smoke tests only.
 * It does NOT enforce security rules. It records every read path so tests can assert
 * what a given role's UI actually touches. */
(function(){
  class TS{constructor(ms){this.ms=ms}toMillis(){return this.ms}toDate(){return new Date(this.ms)}static now(){return new TS(Date.now())}static fromMillis(m){return new TS(m)}static fromDate(d){return new TS(d.getTime())}}
  const SV={_sv:1}, inc=n=>({_inc:n});
  const store=window.__store={docs:{},users:{},reads:[],writes:[],failNextCommit:false,offline:false,needIndex:false};
  store.offline=localStorage.getItem('fake_offline')==='1';
  const offErr=()=>Object.assign(new Error('offline'),{code:'unavailable'});
  const S=window.__SEED||{};Object.assign(store.docs,S.docs||{});Object.assign(store.users,S.users||{});
  const revive=o=>o&&typeof o==='object'?(Object.keys(o).length===1&&typeof o.ms==='number'?new TS(o.ms):(Object.keys(o).forEach(k=>{o[k]=revive(o[k])}),o)):o;   // seeds write timestamps as {ms:n}
  Object.keys(store.docs).forEach(k=>{store.docs[k]=revive(store.docs[k])});
  let seq=0;const listeners=[];
  const clone=o=>o===null||typeof o!=='object'?o:o instanceof TS?o:Array.isArray(o)?o.map(clone):Object.fromEntries(Object.entries(o).map(([k,v])=>[k,clone(v)]));
  const resolve=(old,v)=>{if(v&&v._sv)return TS.now();if(v&&v._inc!==undefined)return (old||0)+v._inc;return v};
  function applyData(old,d,merge){const out=merge?clone(old||{}):{};Object.keys(d).forEach(k=>{out[k]=resolve(old&&old[k],clone(d[k]))});return out}
  const snap=(id,data)=>({id,exists:data!==undefined,data:()=>data===undefined?undefined:clone(data),ref:null});
  const parent=p=>p.split('/').slice(0,-1).join('/');
  const notify=()=>listeners.slice().forEach(l=>l());
  const rec=(k,p)=>store.reads.push({as:window.__cur||null,k,p});
  function docRef(path){return{path,id:path.split('/').pop(),
    get:async()=>{if(store.offline||store.flaky)throw offErr();rec('get',path);return snap(path.split('/').pop(),store.docs[path])},
    set:async d=>{store.docs[path]=applyData(null,d,false);store.writes.push(path);notify()},
    update:async d=>{if(!store.docs[path])throw Object.assign(new Error('nf'),{code:'not-found'});store.docs[path]=applyData(store.docs[path],d,true);store.writes.push(path);notify()},
    delete:async()=>{delete store.docs[path];notify()},
    onSnapshot:(cb)=>{const id=path.split('/').pop();const fire=()=>{rec('listen',path);cb(snap(id,store.docs[path]))};const l=()=>setTimeout(fire,0);listeners.push(l);l();return()=>{const i=listeners.indexOf(l);if(i>=0)listeners.splice(i,1)}}}}
  const val=v=>v instanceof TS?v.ms:v;
  const cmp={'==':(x,y)=>x===y,'>=':(x,y)=>x>=y,'>':(x,y)=>x>y,'<':(x,y)=>x<y,'<=':(x,y)=>x<=y};
  function colRef(path,filters=[],orders=[],lim=0,after=null){
    const run=()=>{
      let rows=Object.keys(store.docs).filter(p=>parent(p)===path).map(p=>[p,store.docs[p]]).filter(([p,d])=>filters.every(f=>d[f.f]!==undefined&&(cmp[f.o]||(()=>true))(val(d[f.f]),val(f.v))));
      orders.forEach(o=>{rows=rows.filter(([p,d])=>d[o.f]!==undefined)});
      if(orders.length)rows.sort(([,a],[,b])=>{for(const o of orders){const x=val(a[o.f]),y=val(b[o.f]);if(x!==y)return(x<y?-1:1)*(o.d==='desc'?-1:1)}return 0});
      if(after){const i=rows.findIndex(([p])=>p.split('/').pop()===after.id);if(i>=0)rows=rows.slice(i+1)}
      if(lim)rows=rows.slice(0,lim);return rows};
    const needsIdx=()=>store.needIndex&&orders.length&&filters.some(f=>f.f!==orders[0].f);
    const q={path,doc:id=>docRef(path+'/'+(id||('auto'+Math.random().toString(36).slice(2,8)+(++seq)))),
      where:(f,o,v)=>colRef(path,filters.concat([{f,o,v}]),orders,lim,after),orderBy:(f,d)=>colRef(path,filters,orders.concat([{f,d}]),lim,after),limit:n=>colRef(path,filters,orders,n,after),startAfter:s=>colRef(path,filters,orders,lim,s),
      get:async()=>{if(store.offline||store.flaky)throw offErr();if(needsIdx())throw Object.assign(new Error('index'),{code:'failed-precondition'});rec('list',path);const rows=run();const docs=rows.map(([p,d])=>({...snap(p.split('/').pop(),d)}));store.reads[store.reads.length-1].n=docs.length;return{docs,size:docs.length,empty:!docs.length}},
      onSnapshot:(cb)=>{const fire=()=>{if(store.offline)return;rec('listen',path);const docs=run().map(([p,d])=>snap(p.split('/').pop(),d));cb({docs,size:docs.length})};const l=()=>setTimeout(fire,0);listeners.push(l);l();return()=>{const i=listeners.indexOf(l);if(i>=0)listeners.splice(i,1)}}};
    return q}
  function mkDb(){return{doc:docRef,collection:p=>colRef(p),
    batch:()=>{const ops=[];return{set:(r,d)=>{ops.push(()=>{store.docs[r.path]=applyData(null,d,false);store.writes.push(r.path)})},
      update:(r,d)=>{ops.push(()=>{store.docs[r.path]=applyData(store.docs[r.path],d,true);store.writes.push(r.path)})},
      delete:r=>{ops.push(()=>{delete store.docs[r.path]})},
      commit:async()=>{store.commitAttempts=(store.commitAttempts||0)+1;if(store.offline||store.flaky||localStorage.getItem('fake_failcommit')==='1')throw offErr();if(store.failNextCommit){const c=store.failNextCommit===true?'permission-denied':store.failNextCommit;store.failNextCommit=false;throw Object.assign(new Error('fail'),{code:c})}
        ops.forEach(f=>f());notify();if(store.loseAckNextCommit){store.loseAckNextCommit=false;throw Object.assign(new Error('ack lost'),{code:'unavailable'})}}}},
    runTransaction:async fn=>{const ops=[];const tx={get:async r=>{rec('get',r.path);return snap(r.id,store.docs[r.path])},update:(r,d)=>ops.push(()=>{store.docs[r.path]=applyData(store.docs[r.path],d,true)}),set:(r,d)=>ops.push(()=>{store.docs[r.path]=applyData(null,d,false)})};await fn(tx);ops.forEach(f=>f());notify()}}}
  function mkAuth(app){const a={currentUser:(()=>{if(app.secondary)return null;const e=localStorage.getItem('fake_auth'),u=e&&store.users[e];return u?{uid:u.uid,email:e,updatePassword:async()=>{}}:null})(),_cbs:[],
    onAuthStateChanged(cb){a._cbs.push(cb);setTimeout(()=>cb(a.currentUser),0);return()=>{}},
    async signInWithEmailAndPassword(e,p){const u=store.users[e];if(!u||u.pass!==p)throw Object.assign(new Error('bad'),{code:'auth/invalid-credential'});a.currentUser={uid:u.uid,email:e,updatePassword:async np=>{u.pass=np}};if(!app.secondary){window.__cur=e;localStorage.setItem('fake_auth',e)}a._cbs.forEach(c=>c(a.currentUser));return{user:a.currentUser}},
    async createUserWithEmailAndPassword(e,p){if(store.users[e])throw Object.assign(new Error('dup'),{code:'auth/email-already-in-use'});const uid='u'+(++seq);store.users[e]={uid,pass:p};a.currentUser={uid,email:e};return{user:a.currentUser}},
    async signOut(){a.currentUser=null;if(!app.secondary){window.__cur=null;localStorage.removeItem('fake_auth')}a._cbs.forEach(c=>c(null))}};return a}
  const apps={};
  function getApp(name,cfg){name=name||'[DEFAULT]';if(!apps[name]){const app={secondary:name!=='[DEFAULT]'};app._auth=mkAuth(app);app._db=mkDb();app.auth=()=>app._auth;app.firestore=()=>app._db;app.delete=async()=>{};apps[name]=app}return apps[name]}
  const firebase={initializeApp:(cfg,name)=>getApp(name,cfg),auth:()=>getApp().auth(),firestore:()=>getApp().firestore()};
  firebase.firestore=Object.assign(()=>getApp().firestore(),{FieldValue:{serverTimestamp:()=>SV,increment:inc},Timestamp:TS});
  try{Object.defineProperty(Navigator.prototype,'onLine',{configurable:true,get:()=>!store.offline})}catch(e){}
  window.__setOffline=v=>{store.offline=!!v;localStorage.setItem('fake_offline',v?'1':'0');window.dispatchEvent(new Event(v?'offline':'online'));if(!v)notify()};
  window.__setDoc=(p,d)=>{store.docs[p]=d;notify()};   // test hook: simulates ANOTHER device (e.g. the manager) changing data
  window.firebase=firebase;
})();
