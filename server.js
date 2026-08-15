require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const Razorpay = require('razorpay');
const { startAdminBot } = require('./admin_bot');

const app = express();
const PORT = process.env.PORT || 8000;

// Security Middleware: Helmet (CSP, HSTS, X-Frame-Options, etc)
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://checkout.razorpay.com"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            imgSrc: ["'self'", "data:", "blob:", "https://*"],
            connectSrc: ["'self'", "https://*"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            frameSrc: ["'self'", "https://checkout.razorpay.com"]
        }
    }
}));

app.disable('x-powered-by');

// CORS configuration (Restrict origin in production)
const corsOptions = {
    origin: process.env.NODE_ENV === 'production' ? ['https://royal-luella-mpscpyq-b44a4574.koyeb.app'] : '*',
    credentials: true,
    optionsSuccessStatus: 200
};
app.use(cors(corsOptions));
app.use(cookieParser());
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

// Initialize Razorpay
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// Database Connection
mongoose.connect(process.env.MONGO_URI)
.then(() => {
    console.log('✅ MongoDB Connected Successfully!');
    // Start Telegram Admin Bot
    startAdminBot();
    // Preload heavy aggregations into memory immediately on startup
    const apiModule = require('./routes/api');
    if(apiModule.preloadHierarchy) {
        apiModule.preloadHierarchy();
    }
})
.catch(err => console.error('❌ MongoDB Connection Error:', err));

// Serve Static Frontend UI
app.use(express.static('public'));

// API Routes
const apiModule = require('./routes/api');
app.use('/api', apiModule.router);

const authRoutes = require('./routes/auth');
app.use('/api/auth', authRoutes);

app.listen(PORT, () => {
  console.log(`🚀 Secure Server running on port ${PORT}`);
});
