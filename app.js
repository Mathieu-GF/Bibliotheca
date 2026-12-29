import {db,existing,addCopy,list} from './database.js';import {start,stop,validISBN,normalize} from './scanner.js?v=21';
const $=id=>document.getElementById(id), msg=s=>$('status').textContent=s, err=e=>msg(e.message||String(e));let current=null,rows=[],busy=false,offset=0,sessionId=null,revision=0,catalogRun=0,catalogTotals=null,catalogLoading=false;
let cacheAt=0,coverEpoch=0,editorRequest=0;
const coverCache=new Map(),coverInflight=new Map(),coverQueue=[];
const coverStates=new WeakMap();
let coverWorkers=0;
function clearCoverCache(){coverEpoch++;coverCache.clear();coverInflight.clear();}
function invalidateCatalogue(covers=true){cacheAt=0;if(covers)clearCoverCache();}

// Text and cover bytes travel separately. Cover reads are limited to the viewport.
const BOOK_FIELDS='id,isbn13,title,subtitle,authors,publisher,collection,publication_year,page_count,publisher_normalized,book_format,literary_domain,book_nature';
async function boundedRead(query,ms=20000){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),ms);
 try{const result=await query.abortSignal(controller.signal);if(result.error)throw result.error;return result;}
 finally{clearTimeout(timer);}
}
function coverVisible(el){
 if(!el.isConnected||!el.getClientRects().length)return false;
 const r=el.getBoundingClientRect();
 return r.bottom>=-180&&r.top<=window.innerHeight+180&&r.right>=-180&&r.left<=window.innerWidth+180;
}
function coverText(el,state,text){
 if(state.control)el.replaceChildren(node('span',text));else{el.className='placeholder';el.textContent=text;}
}
function paintCover(el,state,url,failed=false){
 if(!el.isConnected||state.epoch!==coverEpoch)return;
 coverObserver?.unobserve(el);el.removeAttribute('data-cover-pending');
 if(!url){coverText(el,state,failed?'Couverture indisponible':'Sans couverture');return;}
 const im=document.createElement('img');im.alt=state.control?'Couverture de '+(state.title||'ce livre'):'';im.loading='lazy';im.decoding='async';
 im.onerror=()=>{if(state.control)coverText(el,state,'Image indisponible');else if(im.isConnected){const x=node('div','Image indisponible');x.className='placeholder';im.replaceWith(x);}};
 if(state.control)el.replaceChildren(im);else el.replaceWith(im);
 im.src=url;
}
function getCover(id,epoch){
 if(coverCache.has(id))return Promise.resolve(coverCache.get(id));
 if(coverInflight.has(id))return coverInflight.get(id);
 const job=(async()=>{
  const {data}=await boundedRead(db.from('books').select('id,cover_url').eq('id',id).maybeSingle());
  if(!data)throw Error('Notice inaccessible');
  const url=safeURL(data.cover_url);
  if(epoch===coverEpoch)coverCache.set(id,url);
  return url;
 })();
 coverInflight.set(id,job);
 job.finally(()=>{if(coverInflight.get(id)===job)coverInflight.delete(id);}).catch(()=>{});
 return job;
}
function queueCover(el){
 const state=coverStates.get(el);
 if(!state||state.queued||state.loading||state.epoch!==coverEpoch||!coverVisible(el))return;
 if(coverCache.has(state.id)){paintCover(el,state,coverCache.get(state.id));return;}
 state.queued=true;coverQueue.push(el);pumpCovers();
}
function pumpCovers(){
 while(coverWorkers<3&&coverQueue.length){
  const el=coverQueue.shift(),state=coverStates.get(el);
  if(!state)continue;state.queued=false;
  if(state.epoch!==coverEpoch||!coverVisible(el)){if(!el.isConnected)coverObserver?.unobserve(el);continue;}
  if(coverCache.has(state.id)){paintCover(el,state,coverCache.get(state.id));continue;}
  state.loading=true;coverWorkers++;
  getCover(state.id,state.epoch).then(url=>paintCover(el,state,url),()=>paintCover(el,state,null,true)).finally(()=>{state.loading=false;coverWorkers--;pumpCovers();});
 }
}
const coverObserver=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
 for(const entry of entries)if(entry.isIntersecting)queueCover(entry.target);
},{rootMargin:'180px'}):null;
function watchCover(el,b,control=false){
 const state={id:b.id,title:b.title,epoch:coverEpoch,control,queued:false,loading:false};
 coverStates.set(el,state);el.setAttribute('data-cover-pending','');
 coverText(el,state,b.hasCover===false||!b.id?'Sans couverture':'Couverture…');
 if(b.hasCover===false||!b.id){el.removeAttribute('data-cover-pending');return;}
 if(coverCache.has(b.id)){paintCover(el,state,coverCache.get(b.id));return;}
 coverObserver?.observe(el);
 if(!coverObserver)queueCover(el);
}
function removeCoverWatches(container){
 for(const el of container.querySelectorAll('[data-cover-pending]'))coverObserver?.unobserve(el);
}
function scanCoverViewport(){
 if(coverObserver)return;
 for(const el of document.querySelectorAll('[data-cover-pending]'))queueCover(el);
}
if(!coverObserver){window.addEventListener('scroll',scanCoverViewport,{passive:true,capture:true});window.addEventListener('resize',scanCoverViewport);}

let duplicateBook=null,duplicateCopies=[],duplicateResolve=null;
let cameraActive=false,armed=false,audio,lastCode=null,lastSeen=0;
function cameraState(state,text){$('cameraFrame').dataset.state=state;$('cameraFeedback').textContent=text;}
function rearm(){if(cameraActive){armed=true;cameraState('ready','Présente le code-barres suivant');}}
function beep(){try{const o=audio.createOscillator(),g=audio.createGain();o.frequency.value=880;g.gain.value=.12;o.connect(g);g.connect(audio.destination);o.start();o.stop(audio.currentTime+.13);}catch{}navigator.vibrate?.(80);}
function cameraOff(){cameraActive=false;armed=false;$('cameraFrame').hidden=true;stop($('video'));$('video').hidden=true;$('stop').hidden=true;$('camera').hidden=false;}
function session(s){const id=s?.user.id||null;if(id!==sessionId){if($('duplicateDialog').open)finishDuplicate('cancel');revision++;catalogRun++;editorRequest++;invalidateCatalogue();removeCoverWatches($('controlRows'));removeCoverWatches($('results'));$('controlRows').replaceChildren();$('control').hidden=true;$('scan').hidden=false;$('catalog').hidden=true;catalogTotals=null;catalogLoading=false;rows=[];offset=0;current=null;$('results').replaceChildren();$('editor').close();$('notice').hidden=true;$('count').textContent='';$('more').hidden=true;cameraOff();sessionId=id;}$('login').hidden=!!s;$('private').hidden=!s;}
db.auth.onAuthStateChange((_,s)=>session(s));db.auth.getSession().then(({data})=>session(data.session));
$('login').onsubmit=async e=>{e.preventDefault();const {error}=await db.auth.signInWithPassword({email:$('email').value,password:$('password').value});if(error)err(error);else{$('password').value='';msg('Connexion réussie.');}};
$('logout').onclick=async()=>{const {error}=await db.auth.signOut();if(error)err(error);else msg('Déconnecté.');};
for(const k of ['location','owner']){const v=localStorage.getItem(k);if(v&&[...$(k).options].some(o=>o.value===v))$(k).value=v;$(k).onchange=()=>localStorage.setItem(k,$(k).value);}
$('camera').onclick=async()=>{if(busy)return;try{audio=audio||new (window.AudioContext||window.webkitAudioContext)();audio.resume().catch(()=>{});}catch{}cameraActive=true;armed=true;lastCode=null;$('cameraFrame').hidden=false;$('video').hidden=false;$('stop').hidden=false;$('camera').hidden=true;cameraState('ready','Cadre le code-barres');try{await start($('video'),code=>{const now=Date.now(),same=code===lastCode&&now-lastSeen<2500;lastCode=code;lastSeen=now;if(same||!armed||busy||!cameraActive)return;armed=false;cameraState('found','ISBN reconnu ✓ '+code);beep();$('isbn').value=code;lookup(code);});}catch(e){cameraOff();err(e);}};$('stop').onclick=cameraOff;
$('lookup').onsubmit=e=>{e.preventDefault();lookup(normalize($('isbn').value));};$('manual').onclick=()=>{if(!busy){cameraOff();$('isbn').value='';fill({});msg('Saisis les informations du livre.');}};
async function json(url){const r=await fetch(url,{signal:AbortSignal.timeout(8500)});if(!r.ok)throw Error('Source indisponible');return r.json();}
function isbn10(isbn){if(!isbn.startsWith("978"))return null;const n=isbn.slice(3,12), c=(11-[...n].reduce((a,v,i)=>a+Number(v)*(10-i),0)%11)%11;return n+(c===10?"X":c);}
async function bnf(isbn){
 const url=new URL('https://catalogue.bnf.fr/api/SRU');
 url.search=new URLSearchParams({version:'1.2',operation:'searchRetrieve',query:`bib.isbn any "${isbn}"${isbn10(isbn)?` or bib.isbn any "${isbn10(isbn)}"`:""}`,recordSchema:'unimarcXchange',maximumRecords:'10'});
 const r=await fetch(url,{signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error('HTTP '+r.status);
 const xml=new DOMParser().parseFromString(await r.text(),'application/xml');
 const nodes=(n,k)=>Array.from(n.getElementsByTagNameNS('*',k));
 if(nodes(xml,'parsererror').length||nodes(xml,'diagnostic').length)throw Error('Réponse SRU invalide');
 const count=nodes(xml,'numberOfRecords')[0];if(!count)throw Error('Réponse SRU inattendue');if(Number(count.textContent)===0)return null;
 for(const rec of nodes(xml,'record')){
 const fields=nodes(rec,'datafield');const fs=(tag,code)=>fields.filter(f=>f.getAttribute('tag')===tag).flatMap(f=>nodes(f,'subfield').filter(s=>s.getAttribute('code')===code).map(s=>s.textContent.trim()));
 const first=(tag,code)=>fs(tag,code)[0];
 if(![...fs('010','a'),...fs('073','a')].some(x=>normalize(x)===isbn))continue;
 const title=first('200','a');if(!title)continue;
 const authors=fields.filter(f=>['700','701','710','711'].includes(f.getAttribute('tag'))).map(f=>{const s=c=>nodes(f,'subfield').find(x=>x.getAttribute('code')===c)?.textContent.trim();return [s('b'),s('a')].filter(Boolean).join(' ');}).filter(Boolean);
 const date=first('214','d')||first('210','d')||'';const pages=first('215','a')||'';
 return {title,subtitle:fs('200','e').join(' : '),authors,publisher:first('214','c')||first('210','c'),collection:first('225','a'),publication_year:Number(date.match(/\b\d{4}\b/)?.[0])||null,page_count:Number(pages.match(/(\d+)\s*p\b/i)?.[1])||null,source:'BnF',source_id:rec.getAttribute('id')||nodes(rec,'controlfield').find(f=>f.getAttribute('tag')==='001')?.textContent||null,metadata:{unimarc:new XMLSerializer().serializeToString(rec)}};
 }
 return null;
}
async function google(isbn){const g=await json('https://www.googleapis.com/books/v1/volumes?q=isbn:'+isbn);const hit=g.items?.find(x=>x.volumeInfo.industryIdentifiers?.some(i=>normalize(i.identifier)===isbn));if(hit){const v=hit.volumeInfo;return {title:v.title,subtitle:v.subtitle,authors:v.authors,publisher:v.publisher,publication_year:parseInt(v.publishedDate)||null,page_count:v.pageCount||null,cover_url:v.imageLinks?.thumbnail?.replace(/^http:/,'https:'),source:'Google Books',source_id:hit.id,metadata:v};}return null;}
async function openlib(isbn){const o=await json('https://openlibrary.org/api/books?bibkeys=ISBN:'+isbn+'&format=json&jscmd=data');const v=o['ISBN:'+isbn];if(v)return {title:v.title,subtitle:v.subtitle,authors:v.authors?.map(a=>a.name),publisher:v.publishers?.map(a=>a.name).join('; '),publication_year:Number(v.publish_date?.match(/\b\d{4}\b/)?.[0])||null,page_count:v.number_of_pages||null,cover_url:v.cover?.large||v.cover?.medium,source:'Open Library',metadata:v};return null;}
function imageProbe(url){return new Promise(resolve=>{if(!url){resolve(null);return;}const im=new Image();const done=v=>{clearTimeout(timer);im.onload=im.onerror=null;resolve(v);};const timer=setTimeout(()=>done(null),4500);im.onload=()=>done(im.naturalWidth>=60&&im.naturalHeight>=80?url:null);im.onerror=()=>done(null);im.src=url;});}
function abeProbe(isbn){return imageProbe('https://pictures.abebooks.com/isbn/'+isbn+'-fr-300.jpg');}
function coverProbe(isbn){return imageProbe('https://covers.openlibrary.org/b/isbn/'+isbn+'-M.jpg?default=false');}
async function bestCover(isbn){const [abe,ol]=await Promise.all([abeProbe(isbn),coverProbe(isbn)]);return abe||ol;}
function coverSource(url){return url?.includes('pictures.abebooks.com')?'AbeBooks France':url?.includes('covers.openlibrary.org')?'Open Library Covers':null;}
async function metadata(isbn){
 const coverTask=bestCover(isbn);
 const sources=[['BnF',bnf],['Google Books',google],['Open Library',openlib]];
 const results=await Promise.all(sources.map(async ([name,fn])=>{try{const book=await fn(isbn);return {name,book,status:book?'notice trouvée':'aucune notice exploitable'};}catch(e){return {name,status:'API inaccessible ou erreur ('+e.message+')'};}}));
 const hits=results.filter(r=>r.book).map(r=>r.book);const book={...(hits[0]||{})};
 for(const h of hits.slice(1))for(const k of ['subtitle','authors','publisher','collection','publication_year','page_count','cover_url'])if((!book[k]||(Array.isArray(book[k])&&!book[k].length))&&h[k])book[k]=h[k];
 const direct=await coverTask;
 book.cover_url=direct||await imageProbe(book.cover_url);
 if(book.title&&book.cover_url)book.metadata={...book.metadata,cover_source:coverSource(book.cover_url)||hits.find(h=>h.cover_url===book.cover_url)?.source||'Source bibliographique'};
 return {...book,diagnostic:results.map(r=>r.name+' : '+r.status).join(' | ')};
}

async function copiesFor(book){let all=[],page;do{const {data,error}=await db.from('copies').select('id,location,owner').eq('book_id',book.id).order('id').range(all.length,all.length+199);if(error)throw error;page=data;all.push(...page);}while(page.length===200);return all;}
function duplicatePrompt(book,copies){duplicateBook=book;duplicateCopies=copies;$('duplicateTitle').textContent=book.title||book.isbn13||'Notice sans titre';$('duplicateAuthors').textContent=(book.authors||[]).join(', ');$('duplicateHeading').textContent=copies.length?'Livre déjà dans votre bibliothèque':'Notice conservée sans exemplaire';$('duplicateList').replaceChildren();for(const c of copies){const li=document.createElement('li');li.textContent=c.location+' · '+c.owner;$('duplicateList').append(li);}$('duplicateCount').textContent=copies.length+' exemplaire(s) enregistré(s)';const im=$('duplicateCover');const url=safeURL(book.cover_url);im.hidden=!url;if(url)im.src=url;else im.removeAttribute('src');$('duplicateOpen').hidden=!copies.length;$('duplicateDialog').showModal();try{const o=audio.createOscillator(),g=audio.createGain();o.frequency.value=330;g.gain.value=.12;o.connect(g);g.connect(audio.destination);o.start();o.stop(audio.currentTime+.35);}catch{}return new Promise(resolve=>duplicateResolve=resolve);}
function finishDuplicate(choice){if(!duplicateResolve)return;const resolve=duplicateResolve;duplicateResolve=null;$('duplicateDialog').close();resolve(choice);}
for(const [id,choice] of [['duplicateAdd','add'],['duplicateOpen','open'],['duplicateCancel','cancel'],['duplicatePurge','purge']])$(id).onclick=()=>finishDuplicate(choice);
$('duplicateDialog').oncancel=e=>{e.preventDefault();finishDuplicate('cancel');};$('duplicateCover').onerror=()=>$('duplicateCover').hidden=true;
async function purgeBook(book){const copies=await copiesFor(book);if(!confirm('Purger définitivement « '+(book.title||book.isbn13||'Sans titre')+' » et ses '+copies.length+' exemplaire(s) ? La couverture et les données seront perdues.'))return false;if(prompt('Pour confirmer la suppression irréversible, écris PURGER')!=='PURGER')return false;const {error}=await db.from('books').delete().eq('id',book.id).select('id').single();if(error)throw error;invalidateCatalogue();return true;}
async function lookup(isbn){if(busy)return;isbn=normalize(isbn);if(!validISBN(isbn)){msg('ISBN invalide. Vérifie les 10 caractères (X final accepté) ou les 13 chiffres.');return;}$('isbn').value=isbn;busy=true;armed=false;current=null;$('notice').hidden=true;const rev=revision;msg('Recherche de '+isbn+'…');try{let old=await existing(isbn);if(rev!==revision)return;if(old){const copies=await copiesFor(old);if(rev!==revision)return;const choice=await duplicatePrompt(old,copies);if(rev!==revision)return;if(choice==='open'){cameraOff();openEditor({...copies[0],books:old});return;}if(choice==='purge'){if(await purgeBook(old)){msg('Notice définitivement purgée.');$('isbn').value='';}else msg('Purge annulée.');rearm();return;}if(choice!=='add'){msg('Aucun exemplaire ajouté.');rearm();return;}}const b=old?{...old,cover_url:old.cover_url||await bestCover(isbn)}:await metadata(isbn);if(rev!==revision)return;fill({...b,isbn13:isbn});if(cameraActive)cameraState('found','ISBN reconnu ✓ '+isbn+' — vérifie la notice');msg(old?'Ajout supplémentaire autorisé.':(b.title?'Notice '+b.source+' trouvée. Vérifie puis enregistre.':'Aucune notice récupérée.')+' '+(b.diagnostic||''));}catch(e){err(e);rearm();}finally{busy=false;}}

let newCover=null;
function fill(b){$('newCandidates').replaceChildren();current=b;newCover=safeURL(b.cover_url);for(const [id,k] of Object.entries({title:'title',subtitle:'subtitle',publisher:'publisher',collection:'collection',year:'publication_year',pages:'page_count',cover:'cover_url'}))$(id).value=b[k]??'';$('cover').value=newCover?.startsWith('https:')?newCover:'';$('authors').value=(b.authors||[]).join('; ');$('notice').hidden=false;preview();}
function safeURL(s){if(typeof s==='string'&&/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s))return s;try{const u=new URL(s);return u.protocol==='https:'?u.href:null;}catch{return null;}}
function preview(){const url=newCover;$('preview').hidden=!url;if(url)$('preview').src=url;else $('preview').removeAttribute('src');}$('cover').onchange=()=>{newCover=safeURL($('cover').value);preview();};$('newRemove').onclick=()=>{newCover=null;$('cover').value='';preview();};$('preview').onerror=()=>$('preview').hidden=true;
$('cancel').onclick=()=>{$('notice').hidden=true;current=null;rearm();};$('notice').onsubmit=async e=>{e.preventDefault();if(busy||!current)return;busy=true;$('save').disabled=true;const b={isbn13:current.isbn13||null,title:$('title').value.trim(),subtitle:$('subtitle').value||null,authors:$('authors').value.split(';').map(s=>s.trim()).filter(Boolean),publisher:$('publisher').value||null,collection:$('collection').value||null,publication_year:Number($('year').value)||null,page_count:Number($('pages').value)||null,cover_url:newCover,source:current.source||'manual',source_id:current.source_id||null,metadata:current.metadata||null};try{await addCopy(b,$('location').value,$('owner').value);invalidateCatalogue();$('notice').hidden=true;$('isbn').value='';current=null;msg('Exemplaire enregistré. Prêt pour le suivant.');if(cameraActive){cameraState('found','Enregistré ✓ — retire le livre');setTimeout(()=>{if(!busy&&!current)rearm();},1800);}}catch(e){err(e);}finally{busy=false;$('save').disabled=false;}};
$('scanTab').onclick=()=>{catalogRun++;editorRequest++;controlRun++;catalogLoading=false;$('scan').hidden=false;$('catalog').hidden=true;$('control').hidden=true;};$('catalogTab').onclick=()=>{editorRequest++;controlRun++;cameraOff();$('scan').hidden=true;$('catalog').hidden=false;$('control').hidden=true;return load();};$('more').onclick=()=>load(true);
async function readCatalogue(active=()=>true,withCovers=false){
 const map=new Map(),size=withCovers?10:200;
 const fields=BOOK_FIELDS+(withCovers?',cover_url':'');
 let start=0;
 for(;;){
  if(!active())return null;
  const {data}=await boundedRead(db.from('copies').select('id,location,owner,created_at,books('+fields+')').order('created_at',{ascending:false}).order('id').range(start,start+size-1),withCovers?30000:20000);
  if(!active())return null;
  for(const r of data)map.set(r.id,r);start+=data.length;if(data.length<size)break;
 }
 return [...map.values()];
}
async function counts(){const results=await Promise.all(['books','copies'].map(t=>boundedRead(db.from(t).select('id',{count:'exact',head:true}))));for(const r of results)if(r.error)throw r.error;return {books:results[0].count,copies:results[1].count};}
async function load(force=false){if(!force&&catalogTotals&&cacheAt){catalogLoading=false;refreshFacets();render();return;}const run=++catalogRun,rev=revision,active=()=>run===catalogRun&&rev===revision;editorRequest++;if(force)clearCoverCache();catalogLoading=true;catalogTotals=null;rows=[];removeCoverWatches($('results'));$('results').replaceChildren();$('count').textContent='— chargement…';$('more').hidden=true;try{for(let attempt=0;attempt<2;attempt++){const data=await readCatalogue(active);if(!active()||!data)return;const totals=await counts();if(!active())return;if(data.length===totals.copies){rows=data;catalogTotals=totals;cacheAt=Date.now();refreshFacets();catalogLoading=false;render();return;}}throw Error('Le catalogue a changé pendant le chargement. Réessaie.');}catch(e){if(active()){catalogLoading=false;$('count').textContent='— chargement incomplet';$('more').textContent='Réessayer';$('more').hidden=false;err(e);}}}
function render(){if(catalogLoading||!catalogTotals)return;const q=$('search').value.toLowerCase();const found=rows.filter(r=>facetMatch(r)&&(!$('filterLocation').value||r.location===$('filterLocation').value)&&(!$('filterOwner').value||r.owner===$('filterOwner').value)&&[r.books?.title,...(r.books?.authors||[]),r.books?.isbn13,r.location,r.owner].join(' ').toLowerCase().includes(q));const sort=$('sort').value;if(sort!=='recent')found.sort((a,b)=>{const key=r=>sort==='author'?(r.books?.authors||[]).join(' '):sort==='title'?r.books?.title||'':r[sort]||'';return key(a).localeCompare(key(b),'fr');});$('more').textContent='Actualiser le catalogue';$('more').hidden=false;$('count').textContent='— '+catalogTotals.books+' notices · '+catalogTotals.copies+' exemplaires'+(q||$('filterLocation').value||$('filterOwner').value||facetDefs.some(([k])=>$('facet_'+k).value)?' · '+found.length+' résultats':'');removeCoverWatches($('results'));$('results').replaceChildren();for(const r of found){const b=r.books||{},el=document.createElement('article');el.className='book';el.tabIndex=0;el.setAttribute('role','button');el.setAttribute('aria-label','Ouvrir '+(b.title||'la notice'));el.onclick=()=>openCatalogueEditor(r,el);el.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openCatalogueEditor(r,el);}};const im=document.createElement('div');im.className='placeholder';el.append(im);for(const [tag,t] of [['strong',b.title],['small',(b.authors||[]).join(', ')],['small',r.location+' · '+r.owner]]){const n=document.createElement(tag);n.textContent=t||'';el.append(n);}$('results').append(el);watchCover(im,b);}}$('search').oninput=render;for(const id of ['filterLocation','filterOwner','sort'])$(id).onchange=render;
$('export').onclick=async()=>{try{const rev=revision;const all=await readCatalogue(()=>rev===revision,true);if(!all||rev!==revision)return;const totals=await counts();if(rev!==revision)return;if(all.length!==totals.copies)throw Error('Catalogue modifié pendant l’export. Réessaie.');const quote=v=>'"'+String(v??'').replace(/^[=+\-@\t\r]/,"'$&").replaceAll('"','""')+'"';const csv=[['ISBN','Titre','Sous-titre','Auteurs','Éditeur','Collection','Année','Pages','Couverture','Lieu','Propriétaire','Éditeur normalisé','Format','Domaine','Nature'],...all.map(r=>{const b=r.books||{};return [b.isbn13,b.title,b.subtitle,(b.authors||[]).join('; '),b.publisher,b.collection,b.publication_year,b.page_count,b.cover_url,r.location,r.owner,b.publisher_normalized,b.book_format,b.literary_domain,b.book_nature];})].map(r=>r.map(quote).join(';')).join('\r\n');const u=URL.createObjectURL(new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=u;a.download='bibliotheca.csv';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);}catch(e){err(e);}};

let editing=null,editCover=null,editCoverDirty=false,editBusy=false,editToken=0;
async function openCatalogueEditor(r,el){
 if(editBusy||!r.books?.id||$('editor').open)return;
 const request=++editorRequest,rev=revision;
 el.setAttribute('aria-busy','true');msg('Ouverture de la notice…');
 try{
  // Fetch the complete current notice before permitting a save, even if its thumbnail has not loaded.
  const {data}=await boundedRead(db.from('books').select(BOOK_FIELDS+',cover_url').eq('id',r.books.id).maybeSingle());
  if(request!==editorRequest||rev!==revision||$('catalog').hidden)return;
  if(!data)throw Error('Notice inaccessible. Actualise le catalogue.');
  openEditor({...r,books:data});msg('');
 }catch(e){if(request===editorRequest&&rev===revision&&!$('catalog').hidden){err(e);alert('Impossible d’ouvrir la notice : '+(e.message||String(e))+'\nRéessaie dans un instant.');}}
 finally{el.removeAttribute('aria-busy');}
}
const editFields={editTitle:'title',editSubtitle:'subtitle',editPublisher:'publisher',editCollection:'collection',editYear:'publication_year',editPages:'page_count',editPublisherNormalized:'publisher_normalized',editFormat:'book_format',editDomain:'literary_domain',editNature:'book_nature'};
const editMsg=s=>$('editStatus').textContent=s;
function setEditCover(url,dirty=true){editCoverDirty=dirty;editCover=safeURL(url);$('editURL').value=editCover?.startsWith('https:')?editCover:'';const im=$('editPreview');im.hidden=!editCover;if(editCover)im.src=editCover;else im.removeAttribute('src');}
function openEditor(r){if(editBusy)return;editing=r;editToken++;$('editCandidates').replaceChildren();const b=r.books||{};for(const [id,k] of Object.entries(editFields)){const el=$(id),v=b[k]??'';if(el.tagName==='SELECT'){for(const opt of [...el.options])if(opt.dataset.extra)opt.remove();if(v&&![...el.options].some(o=>o.value===v)){const opt=new Option(v,v);opt.dataset.extra='1';el.add(opt);}}el.value=v;}$('editAuthors').value=(b.authors||[]).join('; ');$('editISBN').textContent=b.isbn13?'ISBN '+b.isbn13:'Sans ISBN';$('editLocation').value=r.location;$('editOwner').value=r.owner;$('editFind').disabled=false;setEditCover(b.cover_url,false);editMsg('');$('editor').showModal();}
$('editPreview').onerror=()=>{ $('editPreview').hidden=true;editMsg('Image inaccessible : tu peux la remplacer.'); };
$('editClose').onclick=()=>{if(!editBusy)$('editor').close();};$('editor').oncancel=e=>{if(editBusy)e.preventDefault();};$('editor').onclose=()=>{editToken++;editing=null;};
$('editURL').onchange=()=>{setEditCover($('editURL').value);};$('editRemove').onclick=()=>{editToken++;setEditCover(null);editMsg('Couverture retirée : enregistre pour confirmer.');};
let cropTarget=null,cropImage=null,cropPoints=[],cropDrag=-1,cropResult=null,cropToken=0;
const cv=$('cropCanvas'),cx=cv.getContext('2d');
function resetCrop(){cropPoints=[.05,.05,.95,.95];drawCrop();}
function drawCrop(){if(!cropImage)return;const w=cropImage.width,h=cropImage.height,k=Math.min(1,1000/Math.max(w,h));const W=Math.round(w*k),H=Math.round(h*k);if(cv.width!==W||cv.height!==H){cv.width=W;cv.height=H;}cx.drawImage(cropImage,0,0,W,H);const [l,t,r,b]=cropPoints;const x=l*W,y=t*H,ww=(r-l)*W,hh=(b-t)*H;cx.fillStyle='#0009';cx.fillRect(0,0,W,y);cx.fillRect(0,y,x,hh);cx.fillRect(x+ww,y,W-x-ww,hh);cx.fillRect(0,y+hh,W,H-y-hh);const scale=W/(cv.getBoundingClientRect().width||W);cx.strokeStyle='white';cx.lineWidth=2*scale;cx.strokeRect(x,y,ww,hh);cx.lineWidth=4*scale;cx.lineCap='round';for(const [px,py,dx,dy] of [[x,y,1,1],[x+ww,y,-1,1],[x,y+hh,1,-1],[x+ww,y+hh,-1,-1]]){cx.beginPath();cx.moveTo(px+dx*15*scale,py);cx.lineTo(px,py);cx.lineTo(px,py+dy*15*scale);cx.stroke();}}
function pos(e){const r=cv.getBoundingClientRect();return [(e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height];}
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
cv.onpointerdown=e=>{if(cropDrag!==-1)return;const [x,y]=pos(e),[l,t,r,b]=cropPoints,box=cv.getBoundingClientRect(),tol=28;let hx=Math.abs(x-l)*box.width<=tol?'l':Math.abs(x-r)*box.width<=tol?'r':'',hy=Math.abs(y-t)*box.height<=tol?'t':Math.abs(y-b)*box.height<=tol?'b':'';if(x<l-tol/box.width||x>r+tol/box.width||y<t-tol/box.height||y>b+tol/box.height)return;if(!hx&&!hy&&(x<l||x>r||y<t||y>b))return;cropDrag={x,y,rect:[l,t,r,b],hx,hy,id:e.pointerId};cv.setPointerCapture(e.pointerId);e.preventDefault();};
cv.onpointermove=e=>{if(cropDrag===-1||cropDrag.id!==e.pointerId)return;const [x,y]=pos(e),{x:sx,y:sy,rect,hx,hy}=cropDrag;let [l,t,r,b]=rect;const dx=x-sx,dy=y-sy;if(!hx&&!hy){const mx=clamp(dx,-l,1-r),my=clamp(dy,-t,1-b);l+=mx;r+=mx;t+=my;b+=my;}else{if(hx==='l')l=clamp(l+dx,0,r-.06);if(hx==='r')r=clamp(r+dx,l+.06,1);if(hy==='t')t=clamp(t+dy,0,b-.06);if(hy==='b')b=clamp(b+dy,t+.06,1);}cropPoints=[l,t,r,b];drawCrop();};
cv.onpointerup=cv.onpointercancel=cv.onlostpointercapture=()=>{cropDrag=-1;};
function cropMode(preview){cv.hidden=preview;$('cropPreview').hidden=!preview;$('cropConfirm').hidden=!preview;for(const id of ['cropReset','cropRotate','cropApply'])$(id).hidden=preview;}
$('cropReset').onclick=resetCrop;$('cropCancel').onclick=()=>$('cropDialog').close();$('cropBack').onclick=()=>cropMode(false);
$('cropRotate').onclick=()=>{const c=document.createElement('canvas');c.width=cropImage.height;c.height=cropImage.width;const g=c.getContext('2d');g.translate(c.width,0);g.rotate(Math.PI/2);g.drawImage(cropImage,0,0);cropImage=c;resetCrop();};
function rectify(){const [l,t,r,b]=cropPoints,W=cropImage.width,H=cropImage.height,w=(r-l)*W,h=(b-t)*H,k=Math.min(1,1000/Math.max(w,h));const out=document.createElement('canvas');out.width=Math.max(1,Math.round(w*k));out.height=Math.max(1,Math.round(h*k));out.getContext('2d').drawImage(cropImage,l*W,t*H,w,h,0,0,out.width,out.height);return out.toDataURL('image/jpeg',.82);}
$('cropApply').onclick=()=>{try{cropResult=rectify();$('cropPreview').src=cropResult;cropMode(true);$('cropStatus').textContent='';}catch(e){$('cropStatus').textContent=e.message;}};
$('cropUse').onclick=()=>{if(cropResult&&cropTarget?.kind==='new'&&current===cropTarget.book&&revision===cropTarget.rev){newCover=cropResult;$('cover').value='';preview();msg('Couverture recadrée. Enregistre le livre.');}else if(cropResult&&cropTarget?.kind==='edit'&&cropToken===editToken){setEditCover(cropResult);editMsg('Couverture recadrée. Enregistre pour la conserver.');}$('cropDialog').close();};
$('cropDialog').onclose=()=>{cropImage=null;cropResult=null;cropDrag=-1;$('cropPreview').removeAttribute('src');};
async function openCoverFile(f,isNew){if(!f)return;const target={kind:isNew?'new':'edit',book:current,rev:revision},t=++editToken,u=URL.createObjectURL(f);try{const im=new Image();im.src=u;await im.decode();if(t!==editToken||revision!==target.rev||(isNew&&current!==target.book))return;cropTarget=target;const k=Math.min(1,1800/Math.max(im.width,im.height)),c=document.createElement('canvas');c.width=Math.round(im.width*k);c.height=Math.round(im.height*k);c.getContext('2d').drawImage(im,0,0,c.width,c.height);cropImage=c;cropToken=t;cropResult=null;cropMode(false);$('cropStatus').textContent='';$('cropDialog').showModal();resetCrop();}catch{if(t===editToken)(isNew?msg:editMsg)('Image illisible. Essaie une photo JPEG.');}finally{URL.revokeObjectURL(u);}}
for(const id of ['editCamera','editFile','newCamera','newFile'])$(id).onchange=e=>{const f=e.target.files[0];e.target.value='';openCoverFile(f,id.startsWith('new'));};
function lockEdit(v){editBusy=v;for(const x of $('editForm').querySelectorAll('button,input,select'))x.disabled=v; }
$('editForm').onsubmit=async e=>{e.preventDefault();if(!editing||editBusy)return;const r=editing;editToken++;const patch={authors:$('editAuthors').value.split(';').map(x=>x.trim()).filter(Boolean)};if(editCoverDirty)patch.cover_url=editCover;for(const [id,k] of Object.entries(editFields))patch[k]=['publication_year','page_count'].includes(k)?Number($(id).value)||null:$(id).value.trim()||null;const copy={location:$('editLocation').value,owner:$('editOwner').value};lockEdit(true);try{const b=await db.from('books').update(patch).eq('id',r.books.id).select('id').single();if(b.error)throw b.error;invalidateCatalogue();const c=await db.from('copies').update(copy).eq('id',r.id).select('id').single();if(c.error)throw Error('Notice enregistrée, mais exemplaire non modifié : '+c.error.message);for(const row of rows){if(row.books?.id===r.books.id)Object.assign(row.books,patch);if(row.id===r.id)Object.assign(row,copy);}$('editor').close();if(!$('catalog').hidden)await load();msg('Notice mise à jour.');}catch(e){editMsg(e.message);}finally{lockEdit(false);}};
$('editDelete').onclick=async()=>{if(!editing||editBusy||!confirm('Supprimer uniquement cet exemplaire ?'))return;const id=editing.id;lockEdit(true);try{const {error}=await db.from('copies').delete().eq('id',id).select('id').single();if(error)throw error;invalidateCatalogue();$('editor').close();rows=[];offset=0;await load();msg('Exemplaire supprimé.');}catch(e){editMsg(e.message);}finally{lockEdit(false);}};

$('editPurge').onclick=async()=>{if(!editing||editBusy)return;const book=editing.books;lockEdit(true);try{if(!await purgeBook(book))return;$('editor').close();rows=[];offset=0;await load();msg('Notice et exemplaires définitivement purgés.');}catch(e){editMsg(e.message);}finally{lockEdit(false);}};
function refs(edit){const f=k=>$(edit?'edit'+k[0].toUpperCase()+k.slice(1):k).value.trim();return {isbn:edit?editing?.books?.isbn13:current?.isbn13,title:f('title'),authors:f('authors'),publisher:f('publisher')};}
function googleImages(edit){const r=refs(edit);window.open('https://www.google.com/search?tbm=isch&q='+encodeURIComponent([r.isbn,r.title,r.authors,r.publisher,'couverture'].filter(Boolean).join(' ')),'_blank','noopener,noreferrer');}
$('newGoogle').onclick=()=>googleImages(false);$('editGoogle').onclick=()=>googleImages(true);
async function suggestions(edit){const r=refs(edit), box=$(edit?'editCandidates':'newCandidates'), book=edit?editing:current, report=edit?editMsg:msg;box.replaceChildren();report('Recherche de propositions…');const jobs=r.isbn?[abeProbe(r.isbn),coverProbe(r.isbn),google(r.isbn),openlib(r.isbn)]:[];if(r.title)jobs.push(json('https://www.googleapis.com/books/v1/volumes?q='+encodeURIComponent('intitle:'+r.title+' '+r.authors+' '+r.publisher)+'&maxResults=8'));const hits=await Promise.allSettled(jobs);if(book!==(edit?editing:current)||!book)return;const candidates=[];for(const h of hits){if(h.status!=='fulfilled'||!h.value)continue;const v=h.value;if(typeof v==='string'||v.cover_url)candidates.push({url:typeof v==='string'?v:v.cover_url,label:coverSource(typeof v==='string'?v:v.cover_url)||'Recherche ISBN'});for(const item of v.items||[]){const info=item.volumeInfo||{};if(info.imageLinks?.thumbnail)candidates.push({url:info.imageLinks.thumbnail.replace(/^http:/,'https:'),label:[info.title,info.publisher,info.publishedDate].filter(Boolean).join(' · ')+' — édition à vérifier'});}}const checked=await Promise.all(candidates.map(async c=>({...c,url:await imageProbe(safeURL(c.url))})));if(book!==(edit?editing:current))return;const seen=new Set();for(const c of checked){const url=safeURL(c.url);if(!url||seen.has(url))continue;seen.add(url);const button=document.createElement('button');button.type='button';button.className='coverChoice';const im=new Image();im.src=url;im.alt=c.label;const label=document.createElement('span');label.textContent=c.label;button.append(im,label);im.onerror=()=>button.remove();button.onclick=()=>{if(book!==(edit?editing:current))return;if(edit)setEditCover(url);else{newCover=url;$('cover').value=url;preview();}box.replaceChildren();report('Couverture sélectionnée. Vérifie puis enregistre.');};box.append(button);}report(seen.size?'Choisis la bonne édition. La couverture actuelle reste inchangée sans sélection.':'Aucune proposition. Essaie Google Images ou une photo.');}
$('newFind').onclick=()=>suggestions(false);$('editFind').onclick=()=>suggestions(true);
async function retry(edit){const r=refs(edit), book=edit?editing:current, report=edit?editMsg:msg;if(!r.isbn){report('Aucun ISBN disponible.');return;}report('Nouvelle recherche bibliographique…');const b=await metadata(r.isbn);if(book!==(edit?editing:current))return;const fields=edit?editFields:{title:'title',subtitle:'subtitle',publisher:'publisher',collection:'collection',year:'publication_year',pages:'page_count'};for(const [id,k] of Object.entries(fields))if(!['publisher_normalized','book_format','literary_domain','book_nature'].includes(k)&&!$(id).value&&b[k])$(id).value=b[k];const au=$(edit?'editAuthors':'authors');if(!au.value&&b.authors?.length)au.value=b.authors.join('; ');report(b.title?'Champs vides complétés. Vérifie puis enregistre.':'Aucune notice trouvée. '+b.diagnostic);}
$('retryNotice').onclick=()=>retry(false);$('editRetry').onclick=()=>retry(true);
$('ocrISBN').onchange=async e=>{const file=e.target.files[0];e.target.value='';if(!file||busy)return;cameraOff();const rev=revision;busy=true;msg('Lecture des chiffres ISBN…');let worker;try{const {createWorker}=await import('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.esm.min.js');worker=await createWorker('eng');const {data}=await worker.recognize(file);const found=new Set();for(const m of data.text.matchAll(/(?<![0-9])(?:[0-9][ \t\u00a0\u202f\-–—]*){9,12}[0-9Xx](?![0-9Xx])/g)){const code=normalize(m[0]);if(validISBN(code))found.add(code);}if(rev!==revision)return;if(found.size===1){const code=[...found][0];$('isbn').value=code;busy=false;await lookup(code);}else if(found.size>1){$('isbn').value=[...found][0];msg('Plusieurs ISBN détectés : '+[...found].join(', ')+' — vérifie puis lance la recherche.');}else msg('ISBN non reconnu. Cadre uniquement les chiffres ou saisis-les manuellement.');}catch(e){if(rev===revision)msg('Lecture OCR indisponible : saisis les chiffres manuellement.');}finally{busy=false;await worker?.terminate();}};

// Import local: never replace the current cover until crop confirmation.
function coverContext(edit){return {book:edit?editing:current,rev:revision,token:editToken};}
function coverValid(edit,c){return c.book&&c.book===(edit?editing:current)&&c.rev===revision&&c.token===editToken;}
async function importCoverURL(edit,value,ctx=coverContext(edit)){
 const report=edit?editMsg:msg; let url;
 try{url=new URL(value.trim());if(url.protocol!=='https:')throw Error();}catch{report('Colle une adresse HTTPS directe vers une image.');return;}
 try{const response=await fetch(url.href,{signal:AbortSignal.timeout(12000),credentials:'omit',referrerPolicy:'no-referrer'});if(!response.ok)throw Error();const blob=await response.blob();if(!blob.type.startsWith('image/')||blob.size>25000000)throw Error();if(coverValid(edit,ctx))await openCoverFile(blob,!edit);}
 catch{if(coverValid(edit,ctx))report('Import bloqué par le site ou adresse non valide. Enregistre l’image dans Photos, puis utilise Importer une image.');}
}
for(const edit of [false,true]){
 const k=edit?'edit':'new',report=edit?editMsg:msg,field=$(k+'PasteField');
 const showPaste=()=>{field.hidden=false;field.value='';field.focus();report('Colle ici une image ou son adresse, ou importe depuis Photos.');};
 field.addEventListener('paste',e=>{const data=e.clipboardData;const file=[...(data?.items||[])].find(i=>i.kind==='file'&&i.type.startsWith('image/'))?.getAsFile();if(file){e.preventDefault();field.hidden=true;openCoverFile(file,!edit);}else{const value=data?.getData('text/plain');if(value){e.preventDefault();field.hidden=true;importCoverURL(edit,value);}}});
 field.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();const value=field.value;field.hidden=true;importCoverURL(edit,value);}});
 $(k+'Paste').onclick=async()=>{const ctx=coverContext(edit);try{const items=await navigator.clipboard.read();if(!coverValid(edit,ctx))return;for(const item of items){const type=item.types.find(t=>t.startsWith('image/'));if(type){const blob=await item.getType(type);if(coverValid(edit,ctx))await openCoverFile(blob,!edit);return;}}showPaste();}catch{if(coverValid(edit,ctx))showPaste();}};
 $(k+'Link').onclick=()=>{const value=window.prompt('Colle l’adresse directe HTTPS de l’image :');if(value)importCoverURL(edit,value);};
}

const facetDefs=[['publisher_normalized','Éditeur'],['collection','Collection'],['book_format','Format'],['literary_domain','Domaine'],['book_nature','Nature']];
const missing='__missing__';
function node(tag,text){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;}
for(const [k,label] of facetDefs){const l=node('label',label),sel=node('select');sel.id='facet_'+k;sel.add(new Option('Tous',''));sel.onchange=()=>{refreshFacets();render();};l.append(sel);$('facets').append(l);}
function facetValue(r,k){return r.books?.[k]||missing;}
function facetMatch(r,except){return facetDefs.every(([k])=>k===except||!$('facet_'+k).value||facetValue(r,k)===$('facet_'+k).value);}
function refreshFacets(){for(const [k] of facetDefs){const sel=$('facet_'+k),old=sel.value,m=new Map();for(const r of rows){if(!facetMatch(r,k))continue;const v=facetValue(r,k);if(!m.has(v))m.set(v,new Set());m.get(v).add(r.books?.id||r.id);}sel.replaceChildren(new Option('Tous',''));for(const [v,ids] of [...m].sort((a,b)=>a[0].localeCompare(b[0],'fr')))sel.add(new Option((v===missing?'À compléter':v)+' ('+ids.size+')',v));if(old&&!m.has(old))sel.add(new Option(old===missing?'À compléter (0)':old+' (0)',old));sel.value=old;}}
$('resetFacets').onclick=()=>{for(const [k] of facetDefs)$('facet_'+k).value='';for(const k of ['search','filterLocation','filterOwner'])$(k).value='';refreshFacets();render();};
let controlBooks=[],controlRun=0;
$('controlTab').onclick=()=>{cameraOff();catalogRun++;editorRequest++;catalogLoading=false;$('scan').hidden=true;$('catalog').hidden=true;$('control').hidden=false;loadControl();};
async function controlPages(query,active){
 const all=[];for(let i=0;;i+=200){
  if(!active())return null;
  const {data}=await boundedRead(query().range(i,i+199));
  if(!active())return null;
  all.push(...data);if(data.length<200)return all;
 }
}
async function loadControl(force=false){
 if(force)invalidateCatalogue();
 const run=++controlRun,rev=revision,active=()=>run===controlRun&&rev===revision&&!$('control').hidden;
 controlBooks=[];removeCoverWatches($('controlRows'));$('controlRows').replaceChildren();$('controlCount').textContent='Chargement…';
 try{
  const [all,none,empty]=await Promise.all([
   controlPages(()=>db.from('books').select(BOOK_FIELDS).order('title').order('id'),active),
   controlPages(()=>db.from('books').select('id').is('cover_url',null).order('id'),active),
   controlPages(()=>db.from('books').select('id').eq('cover_url','').order('id'),active)
  ]);
  if(!active()||!all||!none||!empty)return;
  const {count}=await boundedRead(db.from('books').select('id',{count:'exact',head:true}));
  if(!active())return;
  if(all.length!==count||new Set(all.map(b=>b.id)).size!==count)throw Error('Base modifiée pendant le chargement. Actualise.');
  const missingIds=new Set([...none,...empty].map(b=>b.id));
  controlBooks=all.map(b=>({...b,hasCover:!missingIds.has(b.id)}));
  renderControl();
 }catch(e){if(active())$('controlCount').textContent=e.message||String(e);}
}
const classFields=[['publisher_normalized','Éditeur normalisé',null],['book_format','Format',['Poche','Grand format']],['literary_domain','Domaine',['Français','Étranger']],['book_nature','Nature',['Fiction','Non-fiction']]];
function renderControl(){const q=$('controlSearch').value.toLowerCase(),f=$('controlMissing').value;const absent=(b,k)=>k==='authors'?!b.authors?.length:k==='cover_url'?!b.hasCover:!b[k];const found=controlBooks.filter(b=>(!f||(f==='any'?classFields.some(([k])=>absent(b,k)):absent(b,f)))&&[b.title,...(b.authors||[]),b.publisher,b.publisher_normalized,b.isbn13].join(' ').toLowerCase().includes(q));$('controlCount').textContent=found.length+' / '+controlBooks.length+' notices';removeCoverWatches($('controlRows'));$('controlRows').replaceChildren();for(const b of found){const row=node('article');row.className='controlRow';const info=node('div');info.append(node('strong',b.title),node('small',(b.authors||[]).join(', ')),node('small',[b.publisher,b.collection,b.isbn13].filter(Boolean).join(' · ')));const thumb=node('div');thumb.className='controlThumb';row.append(thumb,info);const fields=node('div');fields.className='controlFields';const status=node('small');status.setAttribute('role','status');for(const [k,label,opts] of classFields){const l=node('label',label),el=node(opts?'select':'input');if(opts){el.add(new Option('À compléter',''));for(const v of opts)el.add(new Option(v,v));if(b[k]&&!opts.includes(b[k]))el.add(new Option(b[k],b[k]));}el.value=b[k]||'';el.onchange=async()=>{const old=b[k],v=el.value.trim()||null,rev=revision;el.disabled=true;status.textContent='Enregistrement…';try{const {data,error}=await db.from('books').update({[k]:v}).eq('id',b.id).select(k).single();if(error)throw error;if(rev!==revision)return;b[k]=data[k];invalidateCatalogue(false);status.textContent='Enregistré ✓';}catch(e){el.value=old||'';status.textContent=e.message;}finally{el.disabled=false;}};l.append(el);fields.append(l);}row.append(fields,status);$('controlRows').append(row);watchCover(thumb,b,true);}}
$('controlSearch').oninput=renderControl;$('controlMissing').onchange=renderControl;$('controlRefresh').onclick=()=>loadControl(true);
