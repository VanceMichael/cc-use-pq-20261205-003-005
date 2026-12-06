import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bank,dec,holdings,invoice,issueDec,jan,pay,setup} from './support.js';

test('争议隔离已知金额，先收无争议款及裁决后退款',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const bill=invoice(await issueDec(h),'n1');
  const caseInfo=await h.apply('alice','issue-open',{id:'object',bill:bill.id,amount:1000,reason:'核对项目收费'});
  assert.equal(caseInfo.held,1000);
  await h.apply('alice','issue-open',{id:'repeat',bill:bill.id,amount:1,reason:'重复提交'},'case-open');
  await h.apply('cash','payment',pay(bill,bill.amount),'payment-limit');
  await h.apply('cash','payment',pay(bill,bill.amount-1000));
  const frozen=await h.get('alice','invoice/'+bill.id);
  assert.equal(frozen.accounting.open,1000);
  assert.equal(frozen.accounting.payable,0);
  assert.equal(frozen.accounting.frozen,1000);
  await h.apply('alice','issue-note',{id:'ref',issue:'object',class:'evidence',content:'银行原凭证说明'});
  await h.apply('bob','issue-note',{id:'foreign',issue:'object',class:'evidence',content:'不关联'},'issue-scope');
  await h.apply('review','issue-conclude',{issue:'object',decision:'adjusted',amount:700,finding:'确认服务费调减'});
  await h.apply('cash','payment',pay(bill,300,'paid-2'));
  const position=await h.get('manage','invoice/'+bill.id);
  assert.equal(position.accounting.credited,700);
  assert.equal(position.accounting.paid,bill.amount-700);
  assert.equal(position.accounting.open,0);
  await h.apply('alice','issue-open',{id:'another',bill:bill.id,amount:200,reason:'另一独立异议'});
  await h.apply('review','issue-conclude',{issue:'another',decision:'adjusted',amount:200,finding:'二次复核'});
  const candidate=await h.get('cash','refund-room/'+bill.id);
  assert.equal(candidate.excess,200);
  await h.apply('cash','refund',{id:'over',receipt:'paid-2',bill:bill.id,amount:201,reference:'later'},'refund-limit');
  const sent=await h.apply('cash','refund',{id:'returned',receipt:'paid-2',bill:bill.id,amount:200,reference:'refund-card'});
  assert.equal(sent.remaining,0);
  const rem=await h.get('alice','invoice/'+bill.id);
  assert.equal(rem.accounting.refunded,200);
  assert.equal(rem.accounting.surplus,0);
  assert.equal(rem.lines[0].amount,bill.amount);
});

test('一份渠道凭单不能重复核销，部分分配故障整笔回滚',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const invoices=await issueDec(h);
  const a=invoice(invoices,'n1');
  const b=invoice(invoices,'n2');
  const invalid={...pay(a,110),allocations:[{bill:a.id,amount:100},{bill:b.id,amount:10}]};
  const version=h.revision;
  await h.apply('cash','payment',invalid,'allocation-owner');
  assert.equal((await h.fetchJson('/health',null)).data.revision,version);
  assert.equal((await h.get('alice','invoice/'+a.id)).accounting.paid,0);
  const first=h.request('cash','payment',pay(a,100,'r1','ref1'),'same-call');
  const second=h.request('cash','payment',pay(a,200,'r2','ref1'));
  const both=await Promise.all([first(),second()]);
  const ok=both.find(v=>v.status===200);
  assert.ok(ok);
  assert.equal(both.filter(v=>v.status===200).length,1);
  assert.equal(both.find(v=>v.status!==200)?.data.error,'stale');
  h.revision=ok.data.revision;
  await h.apply('cash','payment',pay(a,50,'r3','ref1'),'payment-duplicate');
  const dup=await h.fetchJson('/v1/payment/'+ok.data.result.id,'bob');
  assert.equal(dup.status,403);
  await h.restart();
  const view=await h.get('alice','payment/'+ok.data.result.id);
  assert.equal(view.amount,ok.data.result.amount);
  assert.equal(view.items[0].invoice,a.id);
});

test('银行先到、实收晚录和金额差异各自处理',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const bill=invoice(await issueDec(h),'n1');
  const data=await h.apply('cash','bank-import',{entries:[bank('bank-1','ref-one',120),bank('bank-2','ref-two',201)]});
  assert.deepEqual(data.items.map((r:any)=>r.status),['pending','pending']);
  await h.apply('cash','bank-match',{id:'bank-1'},'bank-no-change');
  await h.apply('cash','payment',pay(bill,120,'r1','ref-one'));
  await h.apply('cash','payment',pay(bill,200,'r2','ref-two'));
  const matched=await h.apply('cash','bank-match',{id:'bank-1'});
  const diff=await h.apply('cash','bank-match',{id:'bank-2'});
  assert.equal(matched.receipt,'r1');
  assert.equal(diff.status,'difference');
  assert.equal(diff.receipt,'r2');
  assert.equal(diff.matchedAt,null);
  const end=dec+10;
  h.advance(end);
  const check=await h.get('cash','bank?from='+dec+'&until='+end+'&channel=card');
  assert.equal(check.channels[0].incoming,321);
  assert.equal(check.channels[0].matchedIn,120);
  assert.equal(check.channels[0].difference,1);
  const ledger=await h.get('cash','cash-exposure?from='+dec+'&until='+end);
  assert.deepEqual(ledger.pendingReceipts.map((r:any)=>r.bank),['difference']);
  const earlier=await h.get('alice','invoice/'+bill.id);
  assert.equal(earlier.accounting.paid,320);
});

test('分期只在金额未变时可确认，提醒按已到期未付部分',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const bill=invoice(await issueDec(h),'n1');
  const first=dec+86400*2;
  const second=dec+86400*3;
  const expires=dec+86400;
  const plan={id:'terms',bill:bill.id,expires,portions:[{by:first,amount:4000},{by:second,amount:bill.amount-4000}]};
  await h.apply('cash','terms-offer',plan);
  await h.apply('bob','terms-accept',{id:'terms'},'agreement-scope');
  await h.apply('alice','terms-accept',{id:'terms'});
  await h.apply('counter','reminder-draft',{id:'early',bills:[bill.id]},'reminder-not-due');
  h.advance(first);
  const saved=await h.apply('counter','reminder-draft',{id:'first',bills:[bill.id]});
  assert.equal(saved.amount,4000);
  await h.apply('cash','payment',pay(bill,600));
  await h.apply('alice','reminder-read',{id:saved.items[0].id},'reminder-outdated');
  const inbox=await h.get('alice','mailbox');
  assert.equal(inbox.items[0].payableNow,3400);
  assert.equal(inbox.items[0].valid,false);
  await h.apply('counter','reminder-withdraw',{id:saved.items[0].id,reason:'已经收下一部分'});
  const next=await h.apply('counter','reminder-draft',{id:'next',bills:[bill.id]});
  assert.equal(next.amount,3400);
  await h.apply('alice','reminder-read',{id:next.items[0].id});
  const terms=await h.get('alice','terms/'+bill.id);
  assert.equal(terms.current.rows[0].paid,600);
  assert.equal(terms.current.expected,3400);
  assert.equal(terms.current.rows[1].paid,0);
});

test('银行部分冲销按可证份额扣减，原收款与历史月结原样保留',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const invoices=await issueDec(h);
  const a=invoice(invoices,'n1');
  const b=invoice(invoices,'n2');
  // 业主 alice 只持有 n1；让同一收款只拆给同一业主的两期是题设场景，
  // 这里用 n1 的两张账期不能同月重复，因此拆给同一业主的两个不同月份。
  // 先收取 n1 的账单，再登记银行原流水。
  const paid=await h.apply('cash','payment',pay(a,a.amount,'r1','bank-r1'));
  await h.apply('cash','bank-import',{entries:[bank('in','bank-r1',a.amount)]});
  h.advance(dec+86400);
  const close=await h.apply('manage','statement-close',{id:'dec',from:dec,before:dec+86400});
  const stored=await h.get('cash','statement/dec');
  const before=await h.get('alice','invoice/'+a.id);
  assert.equal(before.accounting.paid,a.amount);
  // 银行报告部分冲销 300 元，evidence 只有 n1 的份额。
  const reversed=await h.apply('cash','payment-reverse',
    {id:'rv1',receipt:'r1',reference:'bank-r1',direction:'out',amount:300,bill:a.id,reason:'银行报告部分冲销'});
  assert.equal(reversed.state,'applied');
  const after=await h.get('alice','invoice/'+a.id);
  assert.equal(after.accounting.paid,a.amount, '原收款仍保留');
  assert.equal(after.accounting.reversed,300);
  assert.equal(after.accounting.open,300);
  // 历史月结保持原样，重新读取仍是封存值。
  assert.deepEqual(await h.get('cash','statement/dec'),stored);
  assert.equal(close.payment,a.amount);
  // 原凭单详情保留原额，并区分退款与冲销。
  const detail=await h.get('alice','payment/r1');
  assert.equal(detail.amount,a.amount);
  assert.equal(detail.items[0].returned,0);
  assert.equal(detail.items[0].reversed,300);
  // 冲销超出尚未退回的份额时待核对，不落账。
  const over=await h.apply('cash','payment-reverse',
    {id:'rv2',receipt:'r1',reference:'bank-r2',direction:'out',amount:a.amount-299,bill:a.id});
  assert.equal(over.state,'pending');
  assert.equal((await h.get('alice','invoice/'+a.id)).accounting.reversed,300);
  const room=await h.get('cash','reverse-room/r1');
  assert.equal(room.allocations[0].reversed,300);
  assert.equal(room.allocations[0].reversible,a.amount-300);
  // 无法唯一识别的原凭据也待核对。
  const unknown=await h.apply('cash','payment-reverse',
    {id:'rv3',reference:'no-such',direction:'out',amount:100});
  assert.equal(unknown.state,'pending');
  assert.equal(unknown.receipt,null);
  await h.apply('cash','payment-reverse',
    {id:'rv4',receipt:'r1',reference:'bank-r1',direction:'in',amount:100},'reversal-direction');
});

test('已部分退款的原单再冲销只扣未退份额，不能挪到另一账期',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  // 同一业主 alice 的两期账单，一笔收款拆给两期。
  const decRun=await issueDec(h);
  const decBill=invoice(decRun,'n1');
  h.advance(jan);
  const janBill=invoice(await h.apply('cash','bill-issue',{id:'j',month:'2027-01',tariff:'east-base'}),'n1');
  const other=invoice(decRun,'n2');
  const total=decBill.amount+janBill.amount;
  const split={...pay(decBill,total,'r1','ref-total'),
    allocations:[{bill:decBill.id,amount:decBill.amount},{bill:janBill.id,amount:janBill.amount}]};
  await h.apply('cash','payment',split);
  const seen=await h.apply('cash','bank-import',{entries:[bank('in','ref-total',total)]});
  assert.equal(seen.matched,1);
  // 其中一期（12 月）另办退款：先经复核调减 400 形成可退额，再实际退出。
  await h.apply('alice','issue-open',{id:'cut',bill:decBill.id,amount:400,reason:'核对差额'});
  await h.apply('review','issue-conclude',{issue:'cut',decision:'adjusted',amount:400,finding:'确认调减'});
  await h.apply('cash','refund',{id:'rf1',receipt:'r1',bill:decBill.id,amount:400,reference:'refund-dec'});
  // 银行部分冲销 1000，分摊到未退款的 1 月一期。
  const applied=await h.apply('cash','payment-reverse',{id:'rv1',amount:1000,bill:janBill.id,
    reference:'ref-total',direction:'out',reason:'银行报告部分冲销'});
  assert.equal(applied.state,'applied');
  const decView=await h.get('alice','invoice/'+decBill.id);
  const janView=await h.get('alice','invoice/'+janBill.id);
  assert.equal(decView.accounting.reversed,0,'未受影响的 12 月不被冲销');
  assert.equal(decView.accounting.open,0);
  assert.equal(janView.accounting.reversed,1000);
  assert.equal(janView.accounting.open,1000);
  // 12 月已退 400，只剩 22000 可冲；再多一分即待核对，且不推给 1 月。
  const over=await h.apply('cash','payment-reverse',{id:'rv2',amount:decBill.amount-400+1,
    bill:decBill.id,reference:'ref-total-b',direction:'out'});
  assert.equal(over.state,'pending');
  assert.equal((await h.get('alice','invoice/'+decBill.id)).accounting.reversed,0);
  assert.equal((await h.get('alice','invoice/'+janBill.id)).accounting.reversed,1000);
  // 把冲销分摊到原凭单未覆盖的账期时，留待核对而不是硬塞。
  const foreign=await h.apply('cash','payment-reverse',{id:'rv3',amount:100,bill:other.id,
    reference:'ref-other',direction:'out'});
  assert.equal(foreign.state,'pending');
  assert.equal(foreign.receipt,null);
  assert.equal((await h.get('bob','invoice/'+other.id)).accounting.reversed,0);
});

test('当天再次到账与银行重复补递旧凭单区分开',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const bill=invoice(await issueDec(h),'n1');
  // 该账期先收一部分，留下可继续收取的余额。
  await h.apply('cash','payment',pay(bill,bill.amount-500,'r1','same-day'));
  const real=await h.apply('cash','bank-import',{entries:[bank('a1','same-day',bill.amount-500)]});
  assert.equal(real.items[0].status,'matched');
  // 当天再次真正到账：新凭单号，作为新资金入账并与新收款核对。
  await h.apply('cash','payment',pay(bill,500,'r2','second-real'));
  const second=await h.apply('cash','bank-import',{entries:[bank('a2','second-real',500)]});
  assert.equal(second.items[0].status,'matched');
  // 银行把原旧凭单重复补递两份：登记为重复，不计入当天真实资金。
  const copy1=await h.apply('cash','bank-repost',{id:'dup1',original:'a1',reason:'银行重复补递'});
  const copy2=await h.apply('cash','bank-repost',{id:'dup2',original:'a1',reason:'同一旧凭单再次补递'});
  assert.equal(copy1.duplicateOf,'a1');
  assert.equal(copy2.duplicateOf,'a1');
  await h.apply('cash','bank-repost',{id:'dup3',original:'dup1'},'bank-repost-source');
  h.advance(dec+1);
  const report=await h.get('cash','bank?from='+dec+'&until='+(dec+1));
  assert.equal(report.channels[0].incoming,bill.amount);
  assert.equal(report.channels[0].duplicates,2);
  assert.equal(report.channels[0].duplicateAmounts,(bill.amount-500)*2);
  assert.equal(report.items.length,4);
});

test('冲销后的分期重新计算，已发提醒判为过期，下一期重新到期',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const bill=invoice(await issueDec(h),'n1');
  const first=dec+86400*2;
  const second=dec+86400*3;
  const plan={id:'terms',bill:bill.id,expires:dec+86400,
    portions:[{by:first,amount:1000},{by:second,amount:bill.amount-1000}]};
  await h.apply('cash','terms-offer',plan);
  await h.apply('alice','terms-accept',{id:'terms'});
  // 确认分期后收到 100，分期程序把这部分原净收计入首期。
  await h.apply('cash','payment',pay(bill,100,'r1','part'));
  h.advance(first);
  const reminder=await h.apply('counter','reminder-draft',{id:'first',bills:[bill.id]});
  const reversed=await h.apply('cash','payment-reverse',
    {id:'rv1',receipt:'r1',reference:'part',direction:'out',amount:100});
  assert.equal(reversed.state,'applied');
  // 已被计入首期的那 100 被抽回：分期按新净收重算，首期尚未收到足额。
  const terms=await h.get('alice','terms/'+bill.id);
  assert.equal(terms.current.rows[0].paid,0);
  assert.equal(terms.current.rows[0].remaining,1000);
  assert.equal(terms.current.expected,1000);
  // 已发提醒与新事实不一致：业主读回被拒，台面列出待撤回后重新出具。
  await h.apply('alice','reminder-read',{id:reminder.items[0].id},'reminder-outdated');
  const desk=await h.get('counter','reminders');
  assert.deepEqual(desk.toWithdraw,[reminder.items[0].id]);
  await h.apply('counter','reminder-withdraw',{id:reminder.items[0].id,reason:'冲销后金额变化'});
  const next=await h.apply('counter','reminder-draft',{id:'again',bills:[bill.id]});
  assert.equal(next.amount,terms.current.expected);
  // 当天真正再次到账 100：计入首期，并可与银行新流水核对。
  h.advance(first+86400);
  await h.apply('cash','payment',pay(bill,100,'r2','part2'));
  await h.apply('cash','bank-import',{entries:[bank('in2','part2',100)]});
  const paidAgain=await h.get('alice','terms/'+bill.id);
  assert.equal(paidAgain.current.rows[0].paid,100);
  assert.equal(paidAgain.current.rows[0].remaining,900);
});

test('银行流水直接对应冲销，旧月结与已出提醒保持可回查',async t=>{
  const h=await setup();
  t.after(h.close);
  await holdings(h);
  const run=await issueDec(h);
  const bill=invoice(run,'n1');
  await h.apply('cash','payment',pay(bill,bill.amount,'r1','voucher-1'));
  const seen=await h.apply('cash','bank-import',{entries:[bank('in1','voucher-1',bill.amount)]});
  assert.equal(seen.matched,1);
  h.advance(dec+3600);
  // 银行补报一条付出流水，金额为部分冲销。
  const advice=await h.apply('cash','bank-import',
    {entries:[bank('out1','voucher-1-out',500,'out')]});
  assert.equal(advice.items[0].status,'pending');
  const applied=await h.apply('cash','payment-reverse',
    {id:'rv1',receipt:'r1',bank:'out1',amount:500,reason:'银行流水部分冲销'});
  assert.equal(applied.state,'applied');
  assert.equal(applied.receipt,'r1');
  const linked=await h.get('cash','bank?from='+dec+'&until='+(dec+86400));
  const outRow=linked.items.find((r:any)=>r.id==='out1');
  assert.equal(outRow.status,'matched');
  assert.equal(outRow.reversal,'rv1');
  await h.apply('cash','payment-reverse',{id:'rv2',bank:'out1',amount:500},'reversal-bank-reversal');
  // 银行把这条旧的“付出”流水再补递一次，也不能再当作新的冲销。
  const copy=await h.apply('cash','bank-repost',{id:'out1-copy',original:'out1'});
  assert.equal(copy.duplicateOf,'out1');
  await h.apply('cash','payment-reverse',{id:'rv3',bank:'out1-copy',amount:500},'reversal-bank-reversal');
  const billView=await h.get('alice','invoice/'+bill.id);
  assert.equal(billView.accounting.reversed,500);
  assert.equal(billView.accounting.open,500);
  assert.equal(billView.accounting.net,bill.amount-500);
});
