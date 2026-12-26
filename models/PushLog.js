const mongoose = require('mongoose');
// One document per web push (GitHub or Hugging Face); one item per repo.
const item = new mongoose.Schema({ repo: String, repoType: String, branch: String, status: String, error: String, url: String,
    beforeTree: String, afterTree: String, files: [String], revertUrl: String, revertedAt: Date }, { _id: false });
const schema = new mongoose.Schema({ userId: { type: String, index: true }, provider: { type: String, default: 'github' }, account: String, source: String, message: String, items: [item] }, { timestamps: true });
module.exports = mongoose.models.PushLog || mongoose.model('PushLog', schema);
