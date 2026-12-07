import { Request, Response } from 'express';
import crypto from 'crypto';
import db from '@surefy/database';
import { tryCatchAsync } from '@surefy/utils/Controller';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const receiveWebhookTest = tryCatchAsync(async (req: Request & {rawBody?: Buffer}, res: Response) => {
  if (!uuid.test(req.params.id)) return res.status(404).json({error:'Receiver not found'});
  const hook = await db('webhooks').where({id:req.params.id,status:'active'}).whereNull('deleted_at').first();
  const signature = req.get('X-Webhook-Signature') || '';
  if (!hook?.user_id || !hook.secret || !req.rawBody || !/^[a-f0-9]{64}$/i.test(signature)) return res.status(401).json({error:'Invalid signature'});
  const expected = crypto.createHmac('sha256',hook.secret).update(req.rawBody).digest();
  if (!crypto.timingSafeEqual(expected,Buffer.from(signature,'hex'))) return res.status(401).json({error:'Invalid signature'});
  const payload=req.body, deliveryId=req.get('X-Webhook-Delivery') || '';
  if (!payload || payload.user_id !== hook.user_id || payload.company_id !== hook.company_id || !uuid.test(deliveryId)) return res.status(400).json({error:'Only signed events for this owner are accepted'});
  const delivery=await db('webhook_logs').where({id:deliveryId,webhook_id:hook.id}).first();
  if (!delivery || delivery.payload?.id !== payload.id || delivery.event_type !== payload.event) return res.status(400).json({error:'Unknown delivery'});
  const id=crypto.randomUUID(), acknowledgment={received:true,test:payload.test === true,receipt_id:id,event_id:payload.id,event:payload.event};
  await db('webhook_receipts').insert({id,webhook_id:hook.id,company_id:hook.company_id,user_id:hook.user_id,delivery_id:deliveryId,
    payload:JSON.stringify(payload),response_body:JSON.stringify(acknowledgment),response_status_code:200});
  return res.status(200).json(acknowledgment);
});
