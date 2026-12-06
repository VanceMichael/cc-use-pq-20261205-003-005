import type {Book} from '../foundation/book.js';
import type {Action,Allocation,PayMethod,Receipt,Reversal} from '../foundation/types.js';
import {distinct,id,insist,list,money,prose,select,shape,sum} from '../foundation/values.js';
import {permit,scoped} from '../registry/holdings.js';
import {channels} from './moves.js';

function allocations(raw:unknown):Allocation[] {
  return distinct(list(raw,1,30,v=>{
    const d=shape(v,['bill','amount']);
    return {invoice:id(d.bill,'账单'),amount:money(d.amount,'冲销分摊')};
  }),v=>v.invoice);
}

function portion(receipt:Receipt,invoice:string) {
  return receipt.allocations.find(a=>a.invoice===invoice)?.amount??0;
}

export function alreadyReturned(book:Book,receipt:Receipt,invoice:string) {
  const refunded=sum(book.rows('refunds',receipt.estate).filter(r=>
    r.receipt===receipt.id&&r.invoice===invoice),r=>r.amount);
  const reversed=sum(book.rows('reversals',receipt.estate).filter(r=>
    r.state==='applied'&&r.receipt===receipt.id&&r.allocations.some(a=>a.invoice===invoice)),
    r=>sum(r.allocations.filter(a=>a.invoice===invoice),a=>a.amount));
  return refunded+reversed;
}

export function reversible(receipt:Receipt,invoice:string,book:Book) {
  return Math.max(0,portion(receipt,invoice)-alreadyReturned(book,receipt,invoice));
}

// Find the single receipt that the evidence shows to be the original actual
// receipt behind the bank reversal.  Anything else (none, or more than one)
// is left for manual reconciliation rather than guessed.
function identify(book:Book,estate:string,channel:PayMethod|undefined,lines:Allocation[],reference:string) {
  const receipts=book.rows('receipts',estate).filter(r=>!channel||r.channel===channel);
  const byReference=receipts.filter(r=>r.reference===reference);
  if (byReference.length===1) return byReference[0];
  if (byReference.length>1) return null;
  if (lines.length) {
    const matching=receipts.filter(r=>lines.every(line=>portion(r,line.invoice)>0));
    if (matching.length===1) return matching[0];
  }
  return null;
}

export function reverseReceipt(book:Book,ctx:Action,raw:unknown) {
  permit(ctx.actor,'cashier','manager');
  const estate=ctx.actor.estate;
  const d=shape(raw,['id','amount'],
    ['reference','receipt','channel','bank','allocations','bill','reason','direction']);
  const amount=money(d.amount,'冲销金额');
  const bank=d.bank===undefined?null:scoped(book,'bank',d.bank,estate);
  const reference=id(d.reference??bank?.reference,'冲销银行依据');
  const channel=d.channel===undefined?undefined:select(d.channel,channels,'冲销渠道');
  if (d.direction!==undefined) {
    // A reversal removes money, so an inbound advice can never reverse an
    // inbound receipt.
    insist(select(d.direction,['in','out'],'冲销方向')==='out',
      'reversal-direction','冲销必须是银行付出的方向',400);
  }
  insist(!(d.bill!==undefined&&d.allocations!==undefined),'reversal-shape','账单与分摊只能给其中一项',400);
  insist(!bank||bank.direction==='out','reversal-bank-direction','对应的银行流水不是付出方向');
  insist(!bank||bank.amount===amount,'reversal-bank-amount','冲销金额须与银行流水一致');
  insist(!bank||bank.refund===null,'reversal-bank-kind','这条银行流水已作为退款核销');
  insist(!bank||bank.reversal===null,'reversal-bank-reversal','这条银行流水已登记冲销');
  insist(!bank||bank.duplicateOf===null,'reversal-bank-copy','重复补递的旧凭单不能再作新的冲销');
  const usedChannel=channel??bank?.channel;
  const lines=d.bill!==undefined
    ? [{invoice:id(d.bill,'账单'),amount}]
    : d.allocations!==undefined?allocations(d.allocations):[];
  const prior=book.rows('reversals',estate);
  if (bank===null) {
    // A repeated advisory is a duplicate; an ordinary over-limit entry is
    // not, so the operator can retry with a corrected split.
    const applied=prior.filter(r=>r.state==='applied'&&r.reference===reference&&
      (usedChannel===undefined||r.channel===usedChannel));
    insist(!applied.length,'reversal-duplicate','这一冲销银行依据已登记');
  }
  if (usedChannel!==undefined) {
    // One bank voucher can be either a refund or a reversal, never both.
    const mixed=book.rows('refunds',estate).filter(r=>r.reference===reference&&
      book.get('receipts',r.receipt).channel===usedChannel);
    insist(!mixed.length,'reversal-reference','这一银行凭单已作为退款登记');
  }
  const explicitReceipt=d.receipt!==undefined||Boolean(bank?.receipt);
  let receipt=d.receipt===undefined?null:scoped(book,'receipts',d.receipt,estate);
  if (bank?.receipt) {
    insist(!receipt||receipt.id===bank.receipt,'reversal-bank-receipt','银行流水所指的收款与提交的不一致');
    receipt=book.get('receipts',bank.receipt);
  }
  if (!receipt) receipt=identify(book,estate,usedChannel,lines,reference);
  const row=(state:Reversal['state'],why:string|null,allocated:Allocation[]):Reversal=>({
    id:id(d.id,'冲销'),estate,receipt:receipt?.id??null,bank:bank?.id??null,
    channel:usedChannel??bank?.channel??receipt?.channel??'transfer',
    reference,amount,allocations:allocated,state,reason:why,at:ctx.at,by:ctx.actor.id
  });
  if (!receipt) {
    return book.insert('reversals',row('pending','无法唯一识别原实收凭据，待核对',lines),estate);
  }
  if (usedChannel!==undefined&&receipt.channel!==usedChannel) {
    return book.insert('reversals',row('pending','冲销渠道与原实收凭单不一致，待核对',lines),estate);
  }
  if (bank!==null&&!explicitReceipt&&bank.reference!==receipt.reference) {
    // When the original receipt was only guessed from the advisory, the
    // advisory must at least carry that receipt's voucher reference.
    return book.insert('reversals',row('pending','银行流水未指回原实收凭据，待核对',lines),estate);
  }
  if (!lines.length) {
    // Without an evidenced split across the receipt's bills we cannot say
    // which bill's net collection to reduce.
    if (receipt.allocations.length!==1) {
      return book.insert('reversals',row('pending','缺少可证明的账单分摊，待核对',
        receipt.allocations.map(v=>({invoice:v.invoice,amount:0}))),estate);
    }
    lines.push({invoice:receipt.allocations[0].invoice,amount});
  }
  for (const line of lines) {
    if (explicitReceipt&&portion(receipt,line.invoice)===0) {
      return book.insert('reversals',row('pending','冲销分摊不在原实收凭单覆盖的账期内，待核对',
        lines),estate);
    }
    insist(portion(receipt,line.invoice)>0,'reversal-source','这一账单不在原收款凭单的分配内');
    const invoice=scoped(book,'invoices',line.invoice,estate);
    insist(invoice.holder===receipt.holder,'reversal-owner','该账单不属于原缴款人');
  }
  insist(sum(lines,v=>v.amount)===amount,'reversal-total','冲销分摊之和应等于冲销金额',400);
  // Each bill may only lose the part of its original portion that has not
  // already been refunded or reversed.  Exceeding that provable room leaves
  // the whole entry for review instead of pushing the excess to another term.
  const over=lines.some(v=>v.amount>reversible(receipt,v.invoice,book));
  if (over||amount>receipt.amount) {
    return book.insert('reversals',
      row('pending','冲销金额超过尚未被真实退款的原实收份额，待核对',lines),estate);
  }
  const reason=d.reason===undefined?null:prose(d.reason,'冲销缘由',600);
  const applied=book.insert('reversals',row('applied',reason,lines),estate);
  if (bank) {
    // The bank row keeps its arrival facts; linking a reversal only records
    // the relation and clears its outstanding state.
    book.update('bank',{...bank,reversal:applied.id,status:'matched',matchedAt:ctx.at,reason:null});
  }
  return applied;
}

export function reversalDetail(book:Book,ctx:Action,value:string) {
  permit(ctx.actor,'cashier','manager','reviewer');
  const row=scoped(book,'reversals',value,ctx.actor.estate);
  const receipt=row.receipt===null?null:book.get('receipts',row.receipt);
  return {
    ...row,
    original:receipt?{
      id:receipt.id,reference:receipt.reference,channel:receipt.channel,amount:receipt.amount,at:receipt.at,
      allocations:receipt.allocations
    }:null,
    bills:row.allocations.map(line=>{
      const invoice=book.get('invoices',line.invoice);
      return {...line,invoice:invoice.id,month:invoice.month,holder:invoice.holder};
    })
  };
}

export function reversalRoom(book:Book,ctx:Action,receipt:string) {
  permit(ctx.actor,'cashier','manager');
  const row=scoped(book,'receipts',receipt,ctx.actor.estate);
  return {
    receipt:row.id,channel:row.channel,amount:row.amount,
    allocations:row.allocations.map(line=>{
      const returned=alreadyReturned(book,row,line.invoice);
      const refunded=sum(book.rows('refunds',row.estate).filter(r=>
        r.receipt===row.id&&r.invoice===line.invoice),r=>r.amount);
      return {bill:line.invoice,portion:line.amount,refunded,reversed:returned-refunded,
        reversible:Math.max(0,line.amount-returned)};
    }),
    reversible:sum(row.allocations,line=>reversible(row,line.invoice,book)),
    reversals:book.rows('reversals',row.estate).filter(r=>r.receipt===row.id)
      .map(r=>({id:r.id,amount:r.amount,state:r.state,reference:r.reference}))
  };
}
