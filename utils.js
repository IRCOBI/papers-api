const logger = require('./logger')
const outbox = require('./lib/outbox')

let transport = false
let fromEmail = false
let adminEmail = false
let sitename = false
// Why mail isn't working, shown to supers and owners as a banner; null when mail is OK
let mailProblem = null
let mailStopped = false

function setMailProblem (problem) {
  if (!mailProblem) logger.log('MAIL PROBLEM', problem)
  mailProblem = { problem, since: mailProblem ? mailProblem.since : new Date().toISOString() }
}

function clearMailProblem () {
  mailProblem = null
}

function getMailProblem () {
  return mailProblem
}

// Report error but don't call next
function exterminate (req, res, err) {
  logger.error4req(req, 'EXTERMINATE', err)
  res.status(200).json({ ret: 1, status: err.message })
  return false
}

// Report error but don't call next
function giveup (req, res, msg) {
  logger.log4req(req, 'GIVEUP', msg)
  res.status(200).json({ ret: 1, status: msg })
  return false
}

// Return OK and don't call next
function returnOK (req, res, msg, field) {
  const rv = { ret: 0 }
  if (typeof field === 'undefined') field = 'status'
  if (field !== 'status') rv.status = 'OK'
  rv[field] = msg
  res.status(200).json(rv)
  return true
}

function setMailTransport (_transport, _fromEmail, _adminEmail, _sitename) {
  transport = _transport
  fromEmail = _fromEmail
  adminEmail = _adminEmail
  sitename = _sitename
  mailStopped = false
  clearMailProblem()
}

// Sending has been stopped on purpose, so mails are dropped, not kept for later
function stopMail (reason) {
  mailStopped = true
  setMailProblem(reason)
}

function getSiteName () {
  return sitename
}

// Hand one mail to the mail server
function sendNow (mail) {
  const params = {
    from: fromEmail,
    to: mail.to || adminEmail,
    subject: mail.subject,
    text: mail.text
  }
  params.replyTo = fromEmail
  if (mail.bcc) params.bcc = mail.bcc

  return new Promise((resolve, reject) => {
    transport.sendMail(params, (err, info) => {
      if (err) {
        logger.log('Send mail fail', mail.subject, err)
        setMailProblem('Sending email failed: ' + outbox.errorText(err))
        return reject(err)
      }
      logger.log('Sent mail OK', mail.subject, info)
      clearMailProblem()
      resolve(info)
    })
  })
}

function mailServerProblem (err) {
  setMailProblem('Cannot use the mail server, so emails are being kept and will be sent when it recovers: ' + outbox.errorText(err))
}

async function sendWaitingMail () {
  if (!transport || !fromEmail) {
    if (!mailProblem) setMailProblem('Mail is not set up, so emails are being kept and will be sent when it is')
    return
  }
  const err = await outbox.run(sendNow)
  if (err) mailServerProblem(err)
}

// Save a mail, then send it in the background. If it can't be sent now, retryMail tries again later.
// Await this before replying to a request, so the mail is safe: Cloud Run can stop the app after that.
// It never throws, and doesn't wait for the mail server.
// expires (optional): don't send the mail after this time
async function asyncMail (toEmail, subject, message, bccEmail, expires) {
  if (mailStopped) {
    logger.log('Mail stopped so not sending', subject)
    return
  }
  try {
    await outbox.add(toEmail || '', subject, message, bccEmail, expires)
  } catch (e) {
    logger.log('Could not save mail, so sending it without', subject, e.message)
    if (transport && fromEmail) sendNow({ to: toEmail, bcc: bccEmail, subject, text: message }).catch(() => {}) // Already logged
    return
  }
  sendWaitingMail().catch(e => logger.log('Sending waiting mail failed', e.message))
}

// Called at startup and every few minutes: send any waiting mail, or if there's none
// check that the mail server can be used, so that supers and owners are told if not
async function retryMail () {
  if (mailStopped) return
  try {
    if (await outbox.countWaiting() > 0) {
      await sendWaitingMail()
    } else if (transport && transport.verify) {
      try {
        await transport.verify()
        clearMailProblem()
      } catch (e) {
        mailServerProblem(e)
      }
    }
  } catch (e) {
    logger.log('Retrying mail failed', e.message)
  }
}

const asyncSleep = function (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

module.exports = {
  exterminate,
  giveup,
  returnOK,
  asyncMail,
  asyncSleep,
  retryMail,
  setMailTransport,
  stopMail,
  setMailProblem,
  getMailProblem,
  getSiteName
}
