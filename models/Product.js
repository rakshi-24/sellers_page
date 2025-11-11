const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const ProductSchema = new Schema({
  seller: { type: Schema.Types.ObjectId, ref: 'Seller' },
  title: { type: String, required: true },
  description: { type: String },
  category: { type: String },
  condition: { type: String },
  quantity: { type: Number, required: true, min: 1 },
  pricePerUnit: { type: Number },
  totalPrice: { type: Number },
  // recommended target listing: 'buyers' or 'recyclers'
  recommendedListing: { type: String, enum: ['buyers', 'recyclers'], default: 'buyers' },
  // AI-suggested short category (e.g. 'Plastic', 'Electronics', 'Recyclable')
  suggestedCategory: { type: String },
  // raw AI output (stored for auditing/debugging). Keep flexible type.
  rawAI: { type: Schema.Types.Mixed },
  availability: { type: String, default: 'Sell' },
  images: [String],
  // optional human-readable location and coordinates
  location: {
    address: { type: String },
    lat: { type: Number },
    lng: { type: Number }
  },
  postedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Product', ProductSchema);