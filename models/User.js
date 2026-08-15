const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true
  },
  password: {
    type: String, // In a real app, this should be hashed
    required: true
  },
  isVerified: {
    type: Boolean,
    default: false
  },
  verificationOtp: {
    type: String,
    default: null
  },
  otpAttempts: {
    type: Number,
    default: 0
  },
  isSubscribed: {
    type: Boolean,
    default: false
  },
  subscriptionExpiry: {
    type: Date,
    default: null
  },
  assignedSmtp: {
    type: String, // The SMTP connection string assigned to this user
    default: null
  },
  hasUsedFreeTrial: {
    type: Boolean,
    default: false
  },
  deviceToken: {
    type: String, // Server-generated UUID
    default: null
  },
  deviceId: {
    type: String, // Client-supplied ID (will be phased out)
    default: null
  },
  loginAttempts: {
    type: Number,
    default: 0
  },
  lockUntil: {
    type: Date,
    default: null
  },
  telegramId: {
    type: String,
    default: null,
    sparse: true,
    unique: true // Make sure each TG account is linked to only one user
  },
  telegramVerified: {
    type: Boolean,
    default: false
  },
  telegramVerificationToken: {
    type: String,
    default: null
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  resetOtp: {
    type: String,
    default: null
  },
  resetOtpExpiry: {
    type: Date,
    default: null
  }
});

module.exports = mongoose.model('User', userSchema);
