'use strict';

const codePattern=/\b(?:gutschein[- ]?code|rabatt[- ]?code|aktionscode|promocode|coupon(?:[ -]code)?|promo[ -]code|voucher[ -]code|discount[ -]code|code)(?:\s+(?:lautet|ist|is))?\s*(?::|=|\s)\s*["„“'`]?([A-Z0-9][A-Z0-9_-]{3,39})\b/giu;
const nonCodes=new Set(['AKTIVIEREN','ANGEBOT','ANWENDEN','BENUTZEN','BEZAHLEN','COUPON','DEAL','EINGEBEN','EINLÖSEN','ERHALTEN','FOLGT','GÜLTIG','HIER','IHREN','JETZT','KOPIEREN','NUTZEN','ONLINE','RABATT','REDEEM','SICHERN','VERWENDEN','YOUR']);
const months=new Map(Object.entries({januar:1,january:1,februar:2,february:2,märz:3,march:3,april:4,mai:5,may:5,juni:6,june:6,juli:7,july:7,august:8,september:9,oktober:10,october:10,november:11,dezember:12,december:12}));
const expiryPrefix=/(?:gültig\s+bis|einlösbar\s+bis|ablaufdatum|läuft\s+ab\s+am|endet\s+am|valid\s+(?:until|through)|expires(?:\s+on)?)(?:\s+zum|\s+einschließlich)?\s*[:–-]?\s*/giu;
const berlinDate=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit'});

function dateAtStart(text) {
  const iso=/^(20\d{2})-(\d{2})-(\d{2})(?!\d)/.exec(text);
  const numeric=/^(\d{1,2})\.(\d{1,2})\.(20\d{2})(?!\d)/.exec(text);
  const named=/^(\d{1,2})\.?\s+([\p{L}]+)\s+(20\d{2})(?!\d)/u.exec(text);
  const y=Number(iso?.[1]||numeric?.[3]||named?.[3]);
  const m=Number(iso?.[2]||numeric?.[2]||months.get(named?.[2].toLowerCase()));
  const d=Number(iso?.[3]||numeric?.[1]||named?.[1]);
  if (!y||!m||!d) return null;
  const date=new Date(Date.UTC(y,m-1,d));
  return date.getUTCFullYear()===y&&date.getUTCMonth()===m-1&&date.getUTCDate()===d
    ?date.toISOString().slice(0,10):null;
}

function findCoupon(subject,text) {
  const message=`${subject}\n${text}`;
  if (!/rabatt|gutschein|coupon|voucher|discount|promo[ -]?code|sparcode|aktionscode|\bdeal\b/i.test(message)) return null;
  const codes=new Set();
  for (const match of message.matchAll(codePattern)) {
    const code=match[1];
    if (/[A-Z]/i.test(code)&&!nonCodes.has(code.toUpperCase())&&(/\d/.test(code)||code===code.toUpperCase())) {
      codes.add(code.toUpperCase());
    }
  }
  if (!codes.size) return null;
  const dates=[...message.matchAll(expiryPrefix)].map(match=>dateAtStart(message.slice(match.index+match[0].length)));
  const singleExpiry=codes.size===1&&dates.length&&dates.every(value=>value&&value===dates[0]);
  return {expires:singleExpiry?dates[0]:null};
}

const couponExpired=(expires,now)=>Boolean(expires&&expires<berlinDate.format(now));

module.exports={findCoupon,couponExpired};
