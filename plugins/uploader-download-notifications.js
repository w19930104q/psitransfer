 'use strict';

 const debug = require('debug')('psitransfer:plugin:uploader-download-notifications');
 const axios = require('axios');

 function isTrueFlag(value) {
   if (typeof value === 'boolean') return value;
   if (typeof value === 'number') return value !== 0;
   if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
   return false;
 }

 function callbackFromMetadata(metadata = {}) {
   return metadata.notifyUrl
     || metadata.uploaderNotifyUrl
     || metadata.callbackUrl
     || metadata.webhookUrl
     || metadata.notificationUrl
     || null;
 }

 function validHttpUrl(value) {
   try {
     const url = new URL(value);
     return url.protocol === 'http:' || url.protocol === 'https:';
   } catch {
     return false;
   }
 }

 module.exports = function setupUploaderDownloadNotifications(eventBus, app, config) {
   debug('Setup uploader download notifications');

   async function sendCallback(url, payload) {
     if (!validHttpUrl(url)) {
       debug(`Ignoring invalid uploader notification URL: ${url}`);
       return;
     }
     try {
       await axios.post(url, payload, {
         timeout: 5000,
         maxRedirects: 3,
         headers: {
           'Content-Type': 'application/json',
           'X-PsiTransfer-Event': 'uploader.downloaded',
         },
       });
       debug(`Delivered uploader notification to ${url}`);
     } catch (err) {
       console.error(`Uploader notification failed for ${url}: ${err.message}`);
     }
   }

   async function maybeSendMail(payload) {
     const mailOptions = payload.metadata && payload.metadata.mailOpts;
     if (!mailOptions || !mailOptions.to || !config.mailer) return;

     let nodemailer;
     try {
       nodemailer = require('nodemailer');
     } catch {
       debug('nodemailer is not installed; skipping email notification');
       return;
     }

     try {
       const transporter = nodemailer.createTransport(config.mailer);
       const lang = config.languages?.[mailOptions.lang] || config.languages?.[config.defaultLanguage] || {};
       await transporter.sendMail({
         from: config.mailFrom || config.mailer?.auth?.user,
         to: mailOptions.to,
         replyTo: mailOptions.from || mailOptions.to,
         subject: lang.mailSubjectFileDownloaded || 'A file has been downloaded',
         text: [
           `${payload.file} was downloaded.`,
           `File: ${payload.file}`,
           `Download count: ${payload.stats?.downloadCount || 1}`,
           `Time: ${new Date(payload.date).toISOString()}`,
           payload.shareUrl ? `Share: ${payload.shareUrl}` : '',
         ].filter(Boolean).join('\n'),
       });
     } catch (err) {
       console.error(`Uploader email notification failed: ${err.message}`);
     }
   }

   eventBus.on('uploaderDownloaded', async (payload) => {
     const metadata = payload.metadata || {};
     const optedIn = isTrueFlag(metadata.notifyUploader)
       || isTrueFlag(metadata.downloadNotifications);
     if (!optedIn) return;

     const notificationPayload = {
       event: 'uploader.downloaded',
       type: payload.type || 'file',
       sid: payload.sid,
       fid: payload.fid,
       file: payload.file,
       date: payload.date || Date.now(),
       shareUrl: payload.shareUrl || null,
       stats: payload.stats || null,
       metadata: {
         name: metadata.name,
         sid: metadata.sid,
         key: metadata.key,
         uploaderToken: metadata.uploaderToken || metadata.ownerToken || null,
       },
     };

     const callbackUrl = callbackFromMetadata(metadata) || config.uploaderNotificationWebhook || null;
     if (callbackUrl) await sendCallback(callbackUrl, notificationPayload);
     await maybeSendMail(notificationPayload);
   });
 };
