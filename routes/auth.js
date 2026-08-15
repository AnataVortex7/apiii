const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const User = require('../models/User');
const { JWT_SECRET, authMiddleware } = require('../middleware/auth');
const { assignSmtpToUser, sendEmail } = require('../utils/smtpService');
const rateLimit = require('express-rate-limit');

// Rate Limiters
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 mins
    max: 5, // 5 attempts
    message: { success: false, message: 'Too many login attempts, please try again after 15 minutes' }
});

const otpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: { success: false, message: 'Too many OTP requests, please try again later' }
});

// Helper: Generate OTP
const generateOTP = () => Math.floor(100000 + Math.random() * 900000).toString();

// REGISTER (Sends OTP)
router.post('/register', async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({ success: false, message: 'Email and password are required' });
        }

        let user = await User.findOne({ email });
        
        if (user) {
            const isLegacy = (user.isVerified === false && !user.verificationOtp && !user.otpExpiry);
            if (user.isVerified || isLegacy) {
                return res.status(400).json({ success: false, message: 'User already exists' });
            }
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);
        const otp = generateOTP();
        const otpExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

        if (user) {
            // Update unverified user
            user.password = hashedPassword;
            user.verificationOtp = otp;
            user.otpExpiry = otpExpiry;
            user.otpAttempts = 0;
            await user.save();
        } else {
            user = new User({
                email,
                password: hashedPassword,
                verificationOtp: otp,
                otpExpiry: otpExpiry
            });
            await user.save();
        }

        // Send OTP Email
        try {
            const smtpUser = assignSmtpToUser();
            const subject = "MPSC PYQ Tracker - Verify your Email";
            const html = `<h2>Welcome!</h2><p>Your verification OTP is: <strong>${otp}</strong></p><p>It is valid for 15 minutes.</p>`;
            sendEmail(smtpUser, email, subject, `Your OTP is ${otp}`, html).catch(console.error);
        } catch (err) {
            console.error("Email setup failed:", err);
        }

        res.json({ success: true, message: 'Registration initiated. Please check your email for OTP.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error during registration' });
    }
});

// VERIFY EMAIL OTP
router.post('/verify-email', otpLimiter, async (req, res) => {
    try {
        const { email, otp } = req.body;
        const user = await User.findOne({ email });

        if (!user) return res.status(400).json({ success: false, message: 'User not found' });
        if (user.isVerified) return res.status(400).json({ success: false, message: 'Already verified' });
        if (user.otpAttempts >= 5) return res.status(403).json({ success: false, message: 'Max OTP attempts reached. Register again.' });
        if (!user.verificationOtp || user.otpExpiry < new Date()) {
            return res.status(400).json({ success: false, message: 'OTP expired. Please register again.' });
        }

        if (user.verificationOtp !== otp) {
            user.otpAttempts += 1;
            await user.save();
            return res.status(400).json({ success: false, message: 'Invalid OTP' });
        }

        user.isVerified = true;
        user.verificationOtp = null;
        user.otpExpiry = null;
        user.otpAttempts = 0;
        await user.save();

        res.json({ success: true, message: 'Email verified successfully! You can now login.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// LOGIN
router.post('/login', loginLimiter, async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({ success: false, message: 'Email and password are required' });
        }

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(400).json({ success: false, message: 'Invalid credentials' });
        }

        if (user.lockUntil && user.lockUntil > new Date()) {
            return res.status(403).json({ success: false, message: 'Account locked. Try again later.' });
        }

        if (user.isVerified === false && user.verificationOtp) {
            return res.status(403).json({ success: false, message: 'Please verify your email first.' });
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            user.loginAttempts += 1;
            if (user.loginAttempts >= 5) {
                user.lockUntil = new Date(Date.now() + 15 * 60 * 1000); // lock 15 mins
            }
            await user.save();
            return res.status(400).json({ success: false, message: 'Invalid credentials' });
        }

        // Reset login attempts
        user.loginAttempts = 0;
        user.lockUntil = null;

        // Device Lock Logic (Server-side)
        const incomingDeviceToken = req.cookies.device_token;
        
        if (user.deviceToken) {
            if (!incomingDeviceToken || incomingDeviceToken !== user.deviceToken) {
                return res.status(403).json({ success: false, message: 'Account is locked to another device.' });
            }
        } else {
            // First login, bind device
            const newDeviceToken = crypto.randomUUID();
            user.deviceToken = newDeviceToken;
            res.cookie('device_token', newDeviceToken, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'strict',
                maxAge: 365 * 24 * 60 * 60 * 1000 // 1 year
            });
        }
        await user.save();

        const token = jwt.sign(
            { id: user._id, email: user.email, isSubscribed: user.isSubscribed },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.cookie('jwt', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict',
            maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
        });

        res.json({ 
            success: true, 
            message: 'Login successful',
            user: { 
                email: user.email, 
                isSubscribed: user.isSubscribed,
                subscriptionPlan: user.subscriptionPlan,
                subscriptionExpiry: user.subscriptionExpiry,
                hasUsedFreeTrial: user.hasUsedFreeTrial,
                telegramVerified: user.telegramVerified
            }
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error during login' });
    }
});

// LOGOUT
router.post('/logout', (req, res) => {
    res.clearCookie('jwt');
    res.json({ success: true, message: 'Logged out successfully' });
});

// TELEGRAM LINKING INITIATION
router.post('/telegram/link', authMiddleware, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false });

        if (user.telegramVerified) {
            return res.status(400).json({ success: false, message: 'Already linked' });
        }

        const shortToken = crypto.randomBytes(16).toString('hex');
        user.telegramVerificationToken = shortToken;
        user.telegramTokenExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 mins
        await user.save();

        const botUsername = process.env.TELEGRAM_BOT_USERNAME || 'MpscPyqBot';
        const deepLink = `https://t.me/${botUsername}?start=${shortToken}`;

        res.json({ success: true, link: deepLink });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

// FORGOT PASSWORD - Request OTP
router.post('/forgot-password', otpLimiter, async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) return res.status(400).json({ success: false, message: 'Email is required' });

        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ success: false, message: 'User not found' });

        const otp = generateOTP();
        user.resetOtp = otp;
        user.resetOtpExpiry = new Date(Date.now() + 15 * 60 * 1000); 
        await user.save();

        try {
            const smtpUser = assignSmtpToUser();
            const subject = "MPSC PYQ Tracker - Password Reset OTP";
            const text = `Your OTP for password reset is: ${otp}. It is valid for 15 minutes.`;
            const html = `<h2>Password Reset</h2><p>Your OTP is: <strong>${otp}</strong></p>`;
            sendEmail(smtpUser, email, subject, text, html).catch(console.error);
        } catch (e) {
            console.error(e);
        }

        res.json({ success: true, message: 'OTP sent to email.' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// RESET PASSWORD
router.post('/reset-password', async (req, res) => {
    try {
        const { email, otp, newPassword } = req.body;
        
        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ success: false, message: 'Invalid request' });

        if (!user.resetOtp || user.resetOtpExpiry < Date.now()) {
            return res.status(400).json({ success: false, message: 'OTP expired or invalid' });
        }

        if (user.resetOtp !== otp) {
            return res.status(400).json({ success: false, message: 'Invalid OTP' });
        }

        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(newPassword, salt);
        user.resetOtp = null;
        user.resetOtpExpiry = null;
        user.lockUntil = null;
        user.loginAttempts = 0;
        await user.save();

        res.json({ success: true, message: 'Password reset successfully!' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

module.exports = router;
