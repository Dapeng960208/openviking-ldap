'use strict';
const el = id => document.getElementById(id);
const modal = el('modal'), key = el('key'), submit = el('submit');
const notice = el('hint').textContent;
let timeout, pending;
function reset() {
  clearTimeout(timeout);
  key.value = '';
  key.type = 'password';
  el('show').textContent = '显示';
  el('identity').textContent = '';
  el('hint').textContent = notice;
  el('login').reset();
}
modal.onclose = reset;
el('close').onclick = () => modal.close();
window.addEventListener('pagehide', () => {
  pending?.abort();
  modal.close();
  reset();
});
el('show').onclick = () => {
  key.type = key.type === 'password' ? 'text' : 'password';
  el('show').textContent = key.type === 'password' ? '显示' : '隐藏';
};
el('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(key.value);
    el('hint').textContent = '已复制。关闭弹窗不会清空剪贴板。';
  } catch {
    el('hint').textContent = '无法访问剪贴板，请点击显示后手动复制。';
  }
};
const msg=el('msg'), view=el('view');
const loginText=submit.textContent;
let api=false, busy=false;
function choose(useKey){
  api=useKey;
  reset();
  msg.textContent='';
  el('api').setAttribute('aria-pressed',String(api));
  el('ad').setAttribute('aria-pressed',String(!api));
  el('domain').hidden=view.hidden=el('user').disabled=el('password').disabled=api;
  el('token').hidden=el('credential').disabled=!api;
  el('note').textContent=api?'Studio 将验证密钥权限并保存连接。':'域账号进入个人工作台。Studio 会在此浏览器保存连接。';
}
el('ad').onclick=()=>choose(false);
el('api').onclick=()=>choose(true);
el('copyUrl').onclick=async()=>{
  try {await navigator.clipboard.writeText(location.origin);el('hint').textContent='已复制服务地址。'}
  catch {el('server').select();el('hint').textContent='请手动复制地址。'}
};
function lock(value){
  busy=submit.disabled=view.disabled=el('api').disabled=el('ad').disabled=value;
  submit.textContent=value?'正在验证…':loginText;
}
el('switch').onclick=()=>el('change').close('yes');
el('cancelSwitch').onclick=()=>el('change').close('no');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function connect(secret,ldapUser){
  const base=location.origin;
  if(base!=='https://viking.example.org')throw Error();
  const response=await fetch('/health',{headers:{'X-API-Key':secret},credentials:'omit',cache:'no-store',redirect:'error',signal:pending.signal});
  if(!response.ok)throw Error();
  const id=await response.json();
  const admin=['root','admin'].includes(id.role);
  if(id.version!=='v0.5.10'){msg.textContent='Studio 版本已变化，请点右上角「手动连接」。';throw Error();}
  if(id.auth_mode!=='api_key'||(!admin&&id.role!=='user')||
    (ldapUser&&(id.account_id!=='demo'||id.role!=='user'||id.user_id!==ldapUser)))throw Error();
  // Only the pinned, same-origin Studio setup form may receive this identity.
  const fallback='身份已验证，但 Studio 未确认本站连接。请用「手动连接」核对服务地址和登录身份。';
  submit.textContent='正在连接 Studio…';
  const frame=document.createElement('iframe');
  frame.inert=true;
  frame.style.cssText='position:fixed;inset:0;width:100vw;height:100vh;border:none;pointer-events:none;z-index:-1;visibility:hidden';
  frame.title='Studio 连接验证';
  frame.src='/studio/settings';
  document.body.append(frame);
  let step='读取 Studio 连接',route='';
  const wait=async check=>{
    const start=Date.now();
    while(!pending.signal.aborted){
      const w=frame.contentWindow;
      if(w.location.href!=='about:blank'){
        if(w.location.origin!==base||!w.location.pathname.startsWith('/studio/'))throw Error();
        route=w.location.pathname;
        const value=check(w.document,route,Date.now()-start);
        if(value)return value;
      }
      if(Date.now()-start>8000)throw Error();
      submit.textContent=step+'… '+Math.ceil((Date.now()-start)/1000)+'s';
      await delay(90);
    }
    throw Error();
  };
  try {
    // Existing connections route onboarding to settings in Studio v0.5.10.
    function active(d) {
      const tag=[...d.querySelectorAll('span,div')].find(x=>!x.childElementCount&&/^(已启用|Active|Enabled)$/i.test(x.textContent.trim()));
      if(!tag)return null;
      const info=tag.parentElement.parentElement;
      const labels=[...info.querySelectorAll('*')].map(x=>x.textContent.trim());
      if(!labels.includes(base))return null;
      return {same:labels.includes('['+id.account_id+'/'+id.user_id+']'),doc:d};
    }
    let changed=false;
    const entry=await wait((d,path,elapsed)=>{
      if(path==='/studio/settings'){
        const row=active(d);
        if(row?.same && d.querySelector('a[href="/studio/home"]'))return row;
        if(elapsed>1600&&d.querySelector('a[href="/studio/connections/new"]'))return {doc:d,same:false};
      }
      if(path==='/studio/connections/new'&&d.getElementById('profile-apiKey'))return {doc:d,same:false};
      if(path==='/studio/onboarding'){
        const addr=d.getElementById('setup-new-url');
        if(addr)return addr;
        const menu=d.querySelector('button[aria-label="选择连接"],button[aria-label="Select connection"]');
        if(menu&&!changed){changed=true;menu.click();}
        const item=[...d.querySelectorAll('[role=option]')].find(x=>/添加新服务地址|Add new service/i.test(x.textContent));
        if(item)item.click();
      }
      if(elapsed>2300&&!changed&&path==='/studio/settings'){changed=true;frame.src='/studio/connections/new';}
    });
    if(entry.doc){
      if(!entry.same){
        if(id.role==='root')throw Error();
        const panel=el('change');
        el('target').textContent='已有连接属于其他身份或凭据已失效。是否保留原配置，并添加、启用 '+id.account_id+' / '+id.user_id+'？';
        const accepted=await new Promise(resolve=>{
          panel.onclose=()=>resolve(panel.returnValue==='yes');
          pending.signal.addEventListener('abort',()=>panel.close('no'),{once:true});
          panel.returnValue='no';
          panel.showModal();
        });
        if(!accepted||pending.signal.aborted){msg.textContent='已取消切换，原连接保持不变。';return;}
        const add=[...entry.doc.querySelectorAll('a,button')].find(x=>/^(添加配置|Add profile|Add configuration)$/i.test(x.textContent.trim()));
        step='添加本站连接';
        if(entry.doc.location.pathname!=='/studio/connections/new'){
          if(add)add.click();else frame.src='/studio/connections/new';
        }
        const d=await wait((d,path)=>path==='/studio/connections/new'&&d.getElementById('profile-apiKey')&&d);
        const input=id=>d.getElementById('profile-'+id);
        const safe=()=>input('baseUrl').value===base&&d.querySelector('input[id$="hidden-input"][value="opensource"]')&&!input('adminApiKey').value;
        if(!safe()||input('apiKey').value)throw Error();
        const fill=(name,value)=>{
          const win=d.defaultView;
          Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype,'value').set.call(input(name),value);
          input(name).dispatchEvent(new win.Event('input',{bubbles:true}));
        };
        fill('name',id.account_id+' / '+id.user_id);
        fill('accountId',id.account_id);
        fill('userId',id.user_id);
        fill('apiKey',secret);
        await delay(120);
        const save=[...d.querySelectorAll('button')].find(x=>/^(保存并启用|Save and activate|Save and enable)$/i.test(x.textContent.trim()));
        if(!safe()||input('apiKey').value!==secret||pending.signal.aborted||!save||save.disabled)throw Error();
        step='保存并验证';save.click();
        await wait((d,path)=>path==='/studio/settings'&&active(d)?.same);
        await delay(450);
      }
      if(!pending.signal.aborted)location.replace(admin?'/studio/admin/':'/studio/home');
      return;
    }
    const url=entry;
    const doc=url.ownerDocument;
    const next=[...doc.querySelectorAll('button')].find(b=>/^(下一步|Next)$/i.test(b.textContent.trim()));
    if(!next||url.value!==base||doc.querySelector('input[id$="hidden-input"]')?.value!=='new'||!doc.querySelector('input[name=provider][value=opensource]:checked'))throw Error();
    step='打开官方表单';next.click();
    const field=await wait(d=>d.querySelector('form input#setup-key[name=apiKey]'));
    const form=field.form;
    if(field.value||doc.getElementById('setup-adminApiKey')?.value||
       ![...form.querySelectorAll('p')].some(p=>p.textContent.trim()===base))throw Error();
    const win=doc.defaultView;
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype,'value').set.call(field,secret);
    field.dispatchEvent(new win.Event('input',{bubbles:true}));
    await delay(80);
    if(field.value!==secret||!form.isConnected||pending.signal.aborted)throw Error();
    step='验证连接';form.requestSubmit();
    const enter=await wait(d=>{
      const btn=d.querySelector('form button[type=submit]:enabled');
      return btn&&/^(进入|Enter|Open)/i.test(btn.textContent.trim())?btn:null;
    });
    const summary=doc.querySelector('form [role=status]')?.textContent.trim();
    if(id.role!=='root'&&(!id.account_id||!id.user_id||!summary?.endsWith(' '+id.account_id+' / '+id.user_id)))throw Error();
    step='进入工作台';enter.click();
    await wait((d,path)=>/^\/studio\/(home|admin|filesystem)(\/|$)/.test(path));
    await delay(400);
    if(pending.signal.aborted)throw Error();
    location.replace(admin?'/studio/admin/':'/studio/home');
  } catch(e){msg.textContent=fallback+'（'+step+' · '+route.split('/')[2]?.slice(0,24)+'）';throw e;} finally {frame.remove();}
}

async function run(task){
  if(busy)return;
  lock(true);
  msg.textContent='';
  pending=new AbortController();
  const timer=setTimeout(()=>pending.abort(),45000);
  try{await task();}
  catch{if(!msg.textContent)msg.textContent='未能验证身份，请检查凭据或使用手动连接。';}
  finally{clearTimeout(timer);pending=null;lock(false);}
}
el('enter').onclick=()=>{
  const secret=key.value, user=el('user').value.trim().toLowerCase();
  modal.close();
  run(()=>connect(secret,user));
};
el('login').onsubmit=event=>{
  event.preventDefault();
  const justView=event.submitter===view;
  run(async()=>{
    if(api){
      const secret=el('credential').value.trim();
      el('credential').value='';
      return connect(secret);
    }
    const name=el('user').value.trim().toLowerCase();
    if(!/^[a-z0-9._-]+$/.test(name)) {msg.textContent='请输入不带域名的用户名。';return;}
    const bytes = new TextEncoder().encode(name + ':' + el('password').value);
    el('password').value = '';
    const res = await fetch('/login/key', {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      signal: pending.signal,
      headers: {'Authorization': 'Basic ' + btoa(String.fromCharCode(...bytes)), 'X-OV-Login': '1'}
    });
    if (!res.ok) {
      msg.textContent = [401,403].includes(res.status) ? '登录失败，请核对域账号、密码或联系管理员确认权限。'
        : res.status===409 ? '账号与原身份不匹配，请联系管理员核实。' : res.status===503 ? '自动开户暂不可用，请联系管理员。' : res.status === 429 ? '请求过于频繁，请稍后再试。' : '登录服务暂不可用，请稍后再试。';
      return;
    }
    const {result} = await res.json();
    const own = result?.[0];
    if (!Array.isArray(result) || result.length !== 1 || own?.role !== 'user'
        || own.user_id !== name || typeof own.api_key !== 'string'
        || !own.api_key || /[*…]/.test(own.api_key)) {
      msg.textContent = '未找到匹配的个人密钥，请联系管理员。';
      return;
    }

    if(!justView)return connect(own.api_key,own.user_id);
    el('identity').textContent='demo / '+own.user_id+' · USER';
    el('server').value=location.origin;
    key.value=own.api_key;
    modal.showModal();
    timeout=setTimeout(()=>modal.close(),60000);
  });
};
lock(false);
