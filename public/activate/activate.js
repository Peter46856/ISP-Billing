/* eslint-env browser */
'use strict';
(() => {
    let token=window.location.hash.slice(1);
    const form=document.getElementById('activate-form'),error=document.getElementById('setup-error');
    if(!/^[a-f0-9]{64}$/.test(token)){error.textContent='Open the complete invitation link supplied by your software owner, or run npm run setup:owner on the installation computer for owner setup.';form.querySelector('button').disabled=true;}
    form.addEventListener('submit',async event=>{
        event.preventDefault();error.textContent='';
        const data=Object.fromEntries(new FormData(form));
        if(data.password!==data.confirm){error.textContent='Passwords do not match.';return;}
        if(new TextEncoder().encode(data.password).length>72){error.textContent='Password must contain at most 72 UTF-8 bytes.';return;}
        const button=form.querySelector('button');button.disabled=true;
        try{
            const response=await fetch('/api/accounts/activate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,username:data.username,password:data.password}),cache:'no-store',credentials:'omit'});
            let result;try{result=await response.json();}catch(_err){throw new Error('The server returned an unexpected response. Retry this same link.');}
            if(!response.ok)throw new Error(result.error||'Account setup failed.');
            token='';history.replaceState(null,'',window.location.pathname);form.reset();form.querySelectorAll('input').forEach(input=>{input.disabled=true;});button.hidden=true;
            const success=document.getElementById('setup-success');success.textContent='Account created successfully. Your username is ' + result.username + '. Sign in with the password you chose.';success.hidden=false;
            const link=document.getElementById('sign-in');link.href=result.portal==='/platform/'?'/platform/':'/admin/';link.hidden=false;link.focus();
        }catch(err){error.textContent=err.message;button.disabled=false;}
    });
})();
