'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {invoiceQrData,invoiceQr}=require('../src/payment-qr');

const doc={
  review:'passed',
  analysis:{type:'invoice',invoice_facts:{payment_status:{value:'due',evidence:'Zahlungsziel: 14 Tage'}}},
  payment:{amount_cents:46666,currency:'EUR',recipient:'Muster GmbH'}
};
const text='IBAN: DE89 3704 0044 0532 0130 00\nZahlungsziel: 14 Tage\nVerwendungszweck: R-100';

test('SEPA-QR enthält den regulären Betrag und die belegte Referenz',async()=>{
  assert.equal(invoiceQrData(doc,text).payload,[
    'BCD','002','1','SCT','','Muster GmbH','DE89370400440532013000','EUR466.66','','','R-100'
  ].join('\n'));
  const result=await invoiceQr(doc,text);
  assert.match(result.image,/^data:image\/png;base64,iVBOR/);
});

test('Bei bezahlten, ungeprüften oder widersprüchlichen Rechnungen gibt es keinen QR',()=>{
  assert.equal(invoiceQrData(doc,text+'\nBereits vollständig bezahlt.'),null);
  assert.equal(invoiceQrData(doc,text+'\nBetrag wird per Lastschrift\neingezogen.'),null);
  assert.equal(invoiceQrData({...doc,paid_at:'2026-12-05'},text),null);
  assert.equal(invoiceQrData({...doc,review:'manual'},text),null);
  assert.equal(invoiceQrData(doc,text+'\nDie Rechnung wurde bereits bezahlt.'),null);
  assert.equal(invoiceQrData(doc,text+'\nIBAN: DE12 3704 0044 0532 0130 00'),null);
  assert.equal(invoiceQrData(doc,text+'\nIBAN: GB82 WEST 1234 5698 7654 32'),null);
  assert.equal(invoiceQrData(doc,text.replace('0130 00','0130 01')),null);
  assert.equal(invoiceQrData(doc,text+'\nZahlungsreferenz: R-101'),null);
});
