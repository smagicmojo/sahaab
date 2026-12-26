// Sahaab service worker v17 — background message/call notifications.
// Handles FCM background push + local notifications from the app.
importScripts('config.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');
try{
  firebase.initializeApp(self.SAHAAB_FIREBASE_CONFIG);
  const messaging=firebase.messaging();
  messaging.onBackgroundMessage(payload=>{
    const d=payload.data||{}, n=payload.notification||{};
    const title=n.title||d.title||'Sahaab';
    self.registration.showNotification(title,{
      body:n.body||d.body||'New message',
      icon:'icon.svg', badge:'icon.svg',
      tag:d.tag||(d.kind==='call'?'sahaab-call':'sahaab-msg'),
      renotify:true,silent:false,
      requireInteraction:d.kind==='call',
      vibrate:d.kind==='call'?[300,150,300,150,300]:[200,100,200],
      data:{convId:d.convId||'',callId:d.callId||'',url:'./'+(d.convId?'?chat='+encodeURIComponent(d.convId):'')}
    });
  });
}catch(e){console.warn('FCM SW',e)}
self.addEventListener('message',e=>{
  if(e.data&&e.data.type==='SHOW_NOTIFICATION'){
    self.registration.showNotification(e.data.title||'Sahaab',e.data.options||{});
  }
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const url=(e.notification.data&&e.notification.data.url)||'./';
  const convId=e.notification.data&&e.notification.data.convId;
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(list=>{
    for(const client of list){
      if('focus' in client){client.focus();
        if(convId)client.postMessage({type:'OPEN_CHAT',convId});
        return;}
    }
    return clients.openWindow(url);
  }));
});
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(clients.claim()));
