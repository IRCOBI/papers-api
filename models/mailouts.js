// Every mail is saved here before it is sent, so none are lost if the mail server
// can't be reached. See lib/outbox.js

const Sequelize = require('sequelize')

module.exports = (sequelize, DataTypes) => {
  const fields = {
    // id, createdAt and updatedAt: added automatically
    dt: { type: Sequelize.DATE, allowNull: false },
    toemail: { type: Sequelize.TEXT, allowNull: false },
    bccemail: { type: Sequelize.TEXT, allowNull: true },
    subject: { type: Sequelize.TEXT, allowNull: false },
    body: { type: Sequelize.TEXT('medium'), allowNull: false },
    status: { type: Sequelize.ENUM('waiting', 'sent', 'failed', 'expired'), allowNull: false, defaultValue: 'waiting' },
    expires: { type: Sequelize.DATE, allowNull: true }, // Don't send after this, eg password reset links
    claimeduntil: { type: Sequelize.DATE, allowNull: true }, // Being sent now, so leave alone until then
    attempts: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
    lasterror: { type: Sequelize.TEXT, allowNull: true },
    sentdt: { type: Sequelize.DATE, allowNull: true }
  }
  const mailouts = sequelize.define('mailouts', fields, {
    indexes: [{ name: 'mailouts_status', fields: ['status'] }]
  })
  mailouts.fields = fields

  return mailouts
}
