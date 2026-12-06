/* Service Worker — الفتح الفوري دون شبكة.
   - الواجهة (index.html وملفاتها) + مكتبات Firebase + الخطوط: تُخزَّن عند التثبيت وتُقدَّم من الكاش فورًا (stale-while-revalidate للواجهة).
   - لا نعترض أبدًا طلبات Firestore/Auth (بيانات مالية وصلاحيات): تذهب مباشرة للشبكة ولا تُخزَّن هنا.
   - رفع الإصدار = تغيير VERSION فقط؛ الكاش القديم يُحذف عند التفعيل (لا بيانات مستخدم هنا إطلاقًا). */
const VERSION='v4',CACHE='grocery-ms-'+VERSION;
const SHELL=['./','index.html','manifest.json','icon-192.png','icon-512.png'];
const FB='https://www.gstatic.com/firebasejs/10.12.2/';
const CDN=[FB+'firebase-app-compat.js',FB+'firebase-auth-compat.js',FB+'firebase-firestore-compat.js'];
const isCdn=u=>u.indexOf('https://www.gstatic.com/firebasejs/')===0||u.indexOf('https://fonts.googleapis.com/')===0||u.indexOf('https://fonts.gstatic.com/')===0;
self.addEventListener('install',e=>{
  self.skipWaiting();
  e.waitUntil((async()=>{
    const c=await caches.open(CACHE);
    await Promise.all(SHELL.map(u=>c.add(new Request(u,{cache:'reload'})).catch(()=>{})));      // فشل ملف لا يُفشل التثبيت
    await Promise.all(CDN.map(u=>fetch(new Request(u,{mode:'no-cors'})).then(r=>c.put(u,r)).catch(()=>{})));
  })());
});
self.addEventListener('activate',e=>{
  e.waitUntil((async()=>{
    const had=(await caches.keys()).some(k=>k.indexOf('grocery-ms-')===0&&k!==CACHE);
    await Promise.all((await caches.keys()).filter(k=>k!==CACHE&&k.indexOf('grocery-ms-')===0).map(k=>caches.delete(k)));
    await self.clients.claim();
    if(had)(await self.clients.matchAll()).forEach(c=>c.postMessage({type:'sw-update'}));
  })());
});
async function swr(req,key){   // من الكاش فورًا؛ يُحدَّث في الخلفية؛ إن تغيّرت الواجهة نُخبر الصفحة
  const c=await caches.open(CACHE),hit=await c.match(key||req,{ignoreSearch:true});
  const net=fetch(req).then(async res=>{
    if(res&&res.ok){
      const old=hit&&(hit.headers.get('etag')||hit.headers.get('last-modified')),neu=res.headers.get('etag')||res.headers.get('last-modified');
      await c.put(key||req,res.clone());
      if(hit&&old&&neu&&old!==neu)(await self.clients.matchAll()).forEach(x=>x.postMessage({type:'sw-update'}));
    }
    return res}).catch(()=>null);
  if(hit){return hit}                         // لا ننتظر الشبكة إطلاقًا
  const res=await net;return res||new Response('offline',{status:503,headers:{'content-type':'text/plain'}});
}
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET')return;
  const u=new URL(r.url);
  if(u.origin===location.origin){
    if(r.mode==='navigate'||u.pathname.endsWith('/')||u.pathname.endsWith('index.html')){e.respondWith(swr(r,'index.html'));return}
    if(SHELL.some(s=>u.pathname.endsWith('/'+s.replace('./','')))||/\.(png|json|js|css|svg|ico)$/.test(u.pathname)){e.respondWith(swr(r));return}
    return;
  }
  if(isCdn(r.url)){   // نسخ ثابتة بالإصدار: كاش أولًا
    e.respondWith(caches.match(r.url).then(m=>m||fetch(r).then(res=>{const cp=res.clone();caches.open(CACHE).then(c=>c.put(r.url,cp)).catch(()=>{});return res})));
  }
  // أي مضيف آخر (firestore.googleapis.com, identitytoolkit...) لا نلمسه
});
