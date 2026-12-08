(function(){
var q=new URLSearchParams(location.search),root=document.documentElement;
var saved=null;try{saved=localStorage.getItem('mc-theme')}catch(e){}
var def=root.getAttribute('data-default')||'dark';
root.setAttribute('data-theme',q.get('theme')||saved||def);
document.addEventListener('DOMContentLoaded',function(){
 if(q.get('long')){document.querySelectorAll('[data-long]').forEach(function(e){e.textContent=e.getAttribute('data-long')})}
 if(q.get('closed')){document.querySelectorAll('details').forEach(function(d){d.open=false})}
 if(q.get('open')){document.querySelectorAll('details').forEach(function(d){d.open=true});document.querySelectorAll('[data-menu]').forEach(function(m){m.setAttribute('data-open','true')});document.querySelectorAll('[data-menu-btn]').forEach(function(b){b.setAttribute('aria-expanded','true')})}
 document.querySelectorAll('table').forEach(function(t){var h=[].map.call(t.querySelectorAll('thead th'),function(x){return x.textContent.trim()});t.querySelectorAll('tbody tr').forEach(function(r){[].forEach.call(r.children,function(c,i){c.setAttribute('data-label',h[i]||'')})})});
 document.querySelectorAll('[data-theme-toggle]').forEach(function(b){b.addEventListener('click',function(){var n=root.getAttribute('data-theme')==='dark'?'light':'dark';root.setAttribute('data-theme',n);try{localStorage.setItem('mc-theme',n)}catch(e){}})});
 document.querySelectorAll('[data-menu-btn]').forEach(function(b){b.addEventListener('click',function(){var m=document.querySelector('[data-menu="'+b.getAttribute('data-menu-btn')+'"]');var o=m.getAttribute('data-open')==='true';m.setAttribute('data-open',String(!o));b.setAttribute('aria-expanded',String(!o))})});
 document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){try{navigator.clipboard.writeText(b.getAttribute('data-copy'))}catch(e){}var l=b.querySelector('span');var t=l.textContent;l.textContent='Copied';setTimeout(function(){l.textContent=t},1400)})});
 var ticker=document.querySelector('.s7-agents');
 if(ticker){
  var track=ticker.querySelector('.agent-ticker-track');
  var copy=track.firstElementChild.cloneNode(true);
  copy.setAttribute('aria-hidden','true');
  track.append(copy);
  ticker.setAttribute('data-ticker-ready','');
 }
 document.querySelectorAll('[data-tabs]').forEach(function(g){var tabs=g.querySelectorAll('[role=tab]');tabs.forEach(function(t){t.addEventListener('click',function(){tabs.forEach(function(x){x.setAttribute('aria-selected','false')});t.setAttribute('aria-selected','true');document.querySelectorAll('[data-panel]').forEach(function(p){p.hidden=p.getAttribute('data-panel')!==t.getAttribute('data-tab')})})})});
 var sb=document.querySelector('[data-search]');var sd=document.querySelector('[data-search-dialog]');
 if(sb&&sd){sb.addEventListener('click',function(){sd.setAttribute('data-open','true');var i=sd.querySelector('input');i&&i.focus()});document.addEventListener('keydown',function(e){if((e.key==='k'&&(e.metaKey||e.ctrlKey))||e.key==='/'&&document.activeElement.tagName!=='INPUT'){e.preventDefault();sb.click()}if(e.key==='Escape'){sd.setAttribute('data-open','false')}});sd.addEventListener('click',function(e){if(e.target===sd)sd.setAttribute('data-open','false')});if(q.get('search')){sb.click()}}
 if(sb&&!sd){document.addEventListener('keydown',function(e){if(e.key==='k'&&(e.metaKey||e.ctrlKey)){e.preventDefault();location.href=sb.getAttribute('href')}})}
 var rs=document.querySelector('[data-reset]');if(rs){rs.addEventListener('click',function(){var t=document.querySelector('[data-toast]');t.setAttribute('data-open','true');setTimeout(function(){t.setAttribute('data-open','false')},2200)})}
 document.querySelectorAll('[data-view-open]').forEach(function(b){b.addEventListener('click',function(){var a=document.querySelector('[data-view="'+b.getAttribute('data-view-open')+'"]');document.querySelectorAll('[data-view]').forEach(function(v){v.hidden=v!==a})})});
 if(q.get('view')){var a=document.querySelector('[data-view="'+q.get('view')+'"]');if(a){document.querySelectorAll('[data-view]').forEach(function(v){v.hidden=v!==a})}}
});
})();
