'use strict';
document.getElementById('certificate-form').addEventListener('submit',()=>{
 document.getElementById('download-status').textContent='Der Download wurde angefordert. Öffne anschließend die Android-Einstellungen und installiere die Datei als CA-Zertifikat. Der Download allein installiert sie noch nicht.';
 document.getElementById('android-guide').scrollIntoView({behavior:'smooth',block:'start'});
});
