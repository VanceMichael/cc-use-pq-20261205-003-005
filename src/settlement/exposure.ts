import type {Book} from '../foundation/book.js';
import type {Action} from '../foundation/types.js';
import {insist,sum} from '../foundation/values.js';
import {permit} from '../registry/holdings.js';
import {ledgerFor} from '../billing/position.js';

export function cashExposure(book:Book,ctx:Action,from:number,until:number){
  permit(ctx.actor,'cashier','manager');
  insist(from<until&&until-from<=31*86400&&until<=ctx.at+1,'cash-exposure-range','应为过去三十一日内的有效区间',400);
  const e=ctx.actor.estate;
  const views=book.rows('bank',e).filter(r=>r.duplicateOf===null);
  const incoming=new Map(views.flatMap(r=>r.receipt?[[r.receipt,r] as const]:[]));
  const outgoing=new Map(views.flatMap(r=>r.refund?[[r.refund,r] as const]:[]));
  const reversals=new Map(views.flatMap(r=>r.reversal?[[r.reversal,r] as const]:[]));
  const payments=book.rows('receipts',e).filter(r=>r.at>=from&&r.at<until);
  const refunds=book.rows('refunds',e).filter(r=>r.at>=from&&r.at<until);
  const uncheckedIn=payments.filter(r=>incoming.get(r.id)?.status!=='matched');
  const uncheckedOut=refunds.filter(r=>outgoing.get(r.id)?.status!=='matched');
  const reversed=book.rows('reversals',e).filter(r=>r.state==='applied'&&r.at>=from&&r.at<until);
  const pendingReversals=book.rows('reversals',e).filter(r=>r.state==='pending');
  const refundOpen=book.rows('invoices',e).map(bill=>{
    const p=ledgerFor(book,bill);
    return {bill:bill.id,holder:bill.holder,unpaid:p.open,refundable:p.surplus};
  }).filter(r=>r.refundable>0);
  return {
    from,until,
    settledIn:payments.length-uncheckedIn.length,
    settledOut:refunds.length-uncheckedOut.length,
    possibleReturn:sum(refundOpen,r=>r.refundable),
    reversed:sum(reversed,r=>r.amount),
    pendingReceipts:uncheckedIn.map(r=>({
      receipt:r.id,amount:r.amount,channel:r.channel,
      bank:incoming.get(r.id)?.status??'not-received'
    })),
    pendingRefunds:uncheckedOut.map(r=>({
      refund:r.id,receipt:r.receipt,amount:r.amount,
      bank:outgoing.get(r.id)?.status??'not-received'
    })),
    pendingReversals:pendingReversals.map(r=>({
      id:r.id,receipt:r.receipt,bank:r.bank,reference:r.reference,amount:r.amount,reason:r.reason
    })),
    reversalOpen:book.rows('receipts',e).map(r=>{
      const returned=sum(book.rows('refunds',e).filter(f=>f.receipt===r.id),f=>f.amount);
      const applied=sum(book.rows('reversals',e).filter(v=>v.state==='applied'&&v.receipt===r.id),v=>v.amount);
      return {receipt:r.id,amount:r.amount,returned,reversed:applied,
        reversible:Math.max(0,sum(r.allocations,v=>v.amount)-returned-applied)};
    }).filter(r=>r.reversible>0),
    refundOpen
  };
}
