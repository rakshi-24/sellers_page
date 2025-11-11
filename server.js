require('dotenv').config();
const express = require('express');
const path = require('path');
const mongoose = require('mongoose');
const multer = require('multer');
const bodyParser = require('body-parser');
const cors = require('cors');
const helmet = require('helmet');
const fs = require('fs');
const axios = require('axios');
const OpenAI = require('openai');
const os = require('os');

const Product = require('./models/Product');
const Seller = require('./models/Seller');

const app = express();
// Relax CSP for local development so the inline scripts in public/index.html can run.
// In production you should enable a stricter CSP or move scripts to external files.
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// serve uploads and public
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use(express.static(path.join(__dirname, 'public')));

// Log all requests to see what's happening
app.use((req, res, next) => {
  console.log(`${req.method} ${req.path}`);
  next();
});

// MongoDB connection - set MONGO_URI in .env or default to local
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/loopcart';
mongoose.connect(MONGO_URI, { useNewUrlParser: true, useUnifiedTopology: true })
  .then(()=> console.log('Connected to MongoDB'))
  .catch(err => console.error('MongoDB connection error:', err));

// Multer setup for local storage
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const dir = './uploads';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    cb(null, dir);
  },
  filename: function (req, file, cb) {
    const unique = Date.now() + '-' + Math.round(Math.random()*1E9);
    const safe = file.originalname.replace(/\s+/g,'-');
    cb(null, unique + '-' + safe);
  }
});
const upload = multer({ storage: storage });

// OpenAI client (for text generation: description + price suggestion)
const openaiApiKey = process.env.OPENAI_API_KEY || '';
let openaiClient = null;
if (openaiApiKey) {
  openaiClient = new OpenAI({ apiKey: openaiApiKey });
}

// Helper: call OpenAI to generate description and price suggestion
async function callOpenAIForText(title, condition, category) {
  if (!openaiClient) return null;
  const prompt = `You are a helpful assistant for an online marketplace.
Product title: "${title}"
Condition: "${condition}"
Category: "${category}"
Task:
1) Provide a concise, engaging product description (2-3 sentences) suitable for a marketplace listing.
2) Suggest a reasonable price range in INR for this item based on category and condition.
3) Recommend where this item should be listed on our platform. Return a field named "recommended_listing" whose value must be:
   - "recyclers" for ANY plastic items, bottles, recyclable materials, or damaged items
   - "buyers" only for items suitable for direct reuse/resale in good condition
4) Include a field named "suggested_category" to specify the material type. Always use "Plastic" for any plastic items.

IMPORTANT RULES:
- All plastic items MUST be routed to recyclers to promote proper recycling
- Single-use plastics like bottles should always go to recyclers, not buyers
- If unsure about plastic content, err on the side of recycling
- Use "Plastic" as the suggested_category for any plastic items

Return ONLY valid JSON with the fields: "description", "price_range", "recommended_listing", and "suggested_category".
Respond only with valid JSON.`;
  try {
    const resp = await openaiClient.responses.create({
      model: "gpt-4o-mini",
      input: prompt,
      max_output_tokens: 400
    });
    const text = resp.output && resp.output[0] && resp.output[0].content ? resp.output[0].content[0].text || resp.output[0].content[0].text : null;
    // Some SDK responses embed text differently; try to stringify full output fallback
    const outputText = text || JSON.stringify(resp);
    
    // Clean up the response text - remove markdown code blocks and JSON formatting
    let cleanText = outputText
      .replace(/```json\s*|\s*```/g, '')  // Remove JSON code blocks
      .replace(/\\n/g, ' ')               // Remove escaped newlines
      .replace(/\s+/g, ' ')               // Normalize whitespace
      .trim();                            // Trim extra spaces
    
    // Attempt to extract JSON from cleaned text
    const jsonStart = cleanText.indexOf('{');
    const jsonEnd = cleanText.lastIndexOf('}');
    const jsonStr = jsonStart >= 0 && jsonEnd >= 0 ? 
      cleanText.slice(jsonStart, jsonEnd + 1) : cleanText;
    
    let parsed = {};
    try {
      parsed = JSON.parse(jsonStr);
      // Clean up any remaining escaped characters in description
      if (parsed.description) {
        parsed.description = parsed.description
          .replace(/\\"/g, '"')           // Remove escaped quotes
          .replace(/\\n/g, ' ')           // Remove escaped newlines
          .trim();
      }
    } catch (e) {
      // fallback: put entire text as description and empty price
      parsed = { description: cleanText.trim(), price_range: "" };
    }
    return parsed;
  } catch (err) {
    console.error('OpenAI error', err);
    return null;
  }
}

// Helper: call Hugging Face image classification (model: google/vit-base-patch16-224)
async function callHuggingFaceImageClassify(imagePath) {
  const hfKey = process.env.HF_API_KEY || '';
  if (!hfKey) return null;
  try {
    const model = 'google/vit-base-patch16-224';
    const url = `https://api-inference.huggingface.co/models/${model}`;
    const imageBuffer = fs.readFileSync(imagePath);
    const resp = await axios.post(url, imageBuffer, {
      headers: {
        Authorization: `Bearer ${hfKey}`,
        'Content-Type': 'application/octet-stream'
      },
      responseType: 'json',
      timeout: 120000
    });
    // resp.data is typically an array of {label, score}
    return resp.data;
  } catch (err) {
    console.error('HuggingFace error', err && err.response ? err.response.data : err.message);
    return null;
  }
}

// Compute eco-score using a small heuristic if HF or OpenAI not present
function computeEcoScore(category, condition) {
  const catScore = { 'Electronics': 1.0, 'Furniture': 3.0, 'Clothing': 1.5, 'Books': 2.0, 'Home': 1.2 };
  const condMultiplier = condition === 'New' ? 0.8 : (condition === 'Refurbished' ? 1.2 : 1.5);
  const score = Math.round((catScore[category] || 1.0) * condMultiplier * 10) / 10;
  return `${score} eco-points (estimated)`;
}

// Compute recommended listing from AI output or heuristics
function computeRecommendedListing(aiText, title, condition, detectedCategory){
  const lowerCond = (condition || '').toLowerCase();
  const lowerTitle = (title || '').toLowerCase();
  const lowerDetectedCat = (detectedCategory || '').toLowerCase();

  // First check for damaged/broken items - these go to recyclers
  if (lowerCond.includes('damaged') || 
      lowerCond.includes('broken') || 
      lowerCond.includes('parts')) {
    return 'recyclers';
  }

  // Electronics ALWAYS go to buyers (they are reusable)
  const electronicsKeywords = ['electronics', 'phone', 'mobile', 'smartphone', 'laptop', 'computer', 'tablet', 'ipad', 'camera', 'headphone', 'speaker', 'monitor', 'keyboard', 'mouse'];
  const isElectronics = electronicsKeywords.some(k => 
    lowerTitle.includes(k) || 
    lowerDetectedCat.includes(k)
  );
  
  if (isElectronics) {
    return 'buyers';
  }

  // Only route to recyclers if category is explicitly plastic/recyclable
  const recyclableKeywords = ['plastic', 'bottle', 'pet', 'polythene', 'sachet', 'single-use', 'disposable', 'styrofoam', 'polystyrene', 'pp', 'hdpe', 'ldpe'];
  const isPlasticCategory = lowerDetectedCat === 'plastic' || lowerDetectedCat === 'recyclable';
  
  const mentionsRecyclable = isPlasticCategory && recyclableKeywords.some(k => 
    lowerTitle.includes(k) || 
    lowerDetectedCat.includes(k) ||
    (aiText && aiText.description && aiText.description.toLowerCase().includes(k))
  );

  if (isPlasticCategory && mentionsRecyclable) {
    return 'recyclers';
  }

  // Prefer AI recommendation when present
  if (aiText && (aiText.recommended_listing || aiText.recommendedListing || aiText.listing)){
    let rec = (aiText.recommended_listing || aiText.recommendedListing || aiText.listing).toString().toLowerCase();
    if (rec === 'buyers' || rec === 'recyclers') return rec;
  }

  // Default to buyers for reusable categories
  const reusableCats = ['electronics','furniture','clothing','books','home','appliances','mobile','phone','laptop'];
  if (reusableCats.some(c => lowerDetectedCat.includes(c))) return 'buyers';
  
  return 'buyers';
}

// Route: AI enhance - uses OpenAI for text and Hugging Face for image category detection
app.post('/api/ai/enhance', upload.single('image'), async (req, res) => {
  try {
    const { title, condition, category } = req.body;
    let detectedCategory = category || 'Home';
    let imageUrl = null;
    if (req.file) {
      imageUrl = `/uploads/${req.file.filename}`;
      // call Hugging Face to classify image and extract label
      const hfRes = await callHuggingFaceImageClassify(req.file.path);
      if (hfRes && Array.isArray(hfRes) && hfRes.length) {
        // pick top label but don't override if we have a title that suggests a different category
        const top = hfRes[0];
        const hfDetectedCategory = top.label || detectedCategory;
        
        // If title suggests electronics/phone, override image classification
        const titleLower = (title || '').toLowerCase();
        const phoneKeywords = ['phone', 'mobile', 'samsung', 'iphone', 'nokia', 'oneplus', 'motorola', 'xiaomi', 'redmi', 'poco', 'realme', 'vivo', 'oppo', 'google pixel', 'smartphone'];
        const electronicsKeywords = ['laptop', 'computer', 'tablet', 'ipad', 'macbook', 'dell', 'hp', 'lenovo', 'asus', 'monitor', 'keyboard', 'mouse', 'headphone', 'speaker', 'camera'];
        
        if (phoneKeywords.some(k => titleLower.includes(k))) {
          detectedCategory = 'Electronics';
        } else if (electronicsKeywords.some(k => titleLower.includes(k))) {
          detectedCategory = 'Electronics';
        } else {
          detectedCategory = hfDetectedCategory;
        }
      }
    }
    
    // call OpenAI for description + price suggestion
    let aiText = null;
    if (openaiClient) {
      const titleForAi = title || (detectedCategory + ' item');
      aiText = await callOpenAIForText(titleForAi, condition || 'Used', detectedCategory);
    }

    // If AI suggested a category, use it; otherwise use detected
    if (aiText) {
      // prefer explicit suggested_category from AI
      const aiSuggestedCat = (aiText.suggested_category || aiText.suggestedCategory || aiText.category || '').toString().trim();
      if (aiSuggestedCat && aiSuggestedCat !== 'Plastic') {
        detectedCategory = aiSuggestedCat;
      } else if (!aiSuggestedCat) {
        // If AI didn't suggest a category, keep the detected one
        detectedCategory = detectedCategory;
      }
    }

    // build response
    const description = aiText && aiText.description ? aiText.description : (title ? `${title} — ${condition} condition.` : `A ${detectedCategory} item in ${condition} condition.`);
    let priceRangeRaw = aiText && (aiText.price_range || aiText.price) ? (aiText.price_range || aiText.price) : null;
    // normalize price into { low, high }
    let price = null;
    if (priceRangeRaw && typeof priceRangeRaw === 'string'){
      // common formats: "3000-6000", "₹3000 - ₹6000", "3000 to 6000"
      const nums = priceRangeRaw.replace(/[^0-9\-\s]/g,'').trim();
      const parts = nums.split(/[-to]+/i).map(s => s.trim()).filter(Boolean);
      if (parts.length >= 2){
        const low = parseInt(parts[0],10) || null;
        const high = parseInt(parts[1],10) || null;
        price = { low, high };
      } else {
        const val = parseInt(nums,10);
        if (!isNaN(val)) price = { low: val, high: val };
      }
    } else if (priceRangeRaw && typeof priceRangeRaw === 'object'){
      // if AI already returned structured price
      price = priceRangeRaw;
    }

    const eco = computeEcoScore(detectedCategory, condition || 'Used');

    // Decide recommended listing using unified helper (prioritizes material rules)
    const recommendedListing = computeRecommendedListing(aiText, title, condition, detectedCategory);

    // Clean up and normalize AI output
    if (aiText && typeof aiText === 'object') {
      try {
        // Clean up the AI response format
        const cleanAiText = {
          description: aiText.description ? aiText.description.trim() : '',
          price_range: aiText.price_range || '',
          recommended_listing: recommendedListing,
          recommendedListing: recommendedListing,
          suggested_category: aiText.suggested_category || detectedCategory,
          suggestedCategory: aiText.suggested_category || detectedCategory
        };
        aiText = cleanAiText;
      } catch(e) {
        console.error('Error cleaning AI output:', e);
      }
    }

    // Just use the description directly as formatted output to keep it clean and simple
    const formatted = description;

    res.json({ 
      success: true, 
      description, 
      price: price, 
      price_raw: priceRangeRaw, 
      category: detectedCategory, 
      eco, 
      imageUrl, 
      raw_ai: aiText || null,
      recommended_listing: recommendedListing,
      formatted: formatted 
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'AI enhancement failed' });
  }
});

// Save product
app.post('/api/products', upload.array('images', 6), async (req, res) => {
  try {
    // Detailed DEBUG logging
    console.log('=== DEBUG: POST /api/products ===');
    console.log('Request body:', req.body);
    console.log('Files:', req.files);
    console.log('Form data keys:', Object.keys(req.body));
    
    const { 
      sellerName, 
      sellerWhatsApp, 
      title, 
      description, 
      category, 
      condition,
      quantity,
      pricePerUnit,
      totalPrice,
      availability 
    } = req.body;

    // Validate required fields
    if (!title || !sellerWhatsApp || !quantity) {
      return res.status(400).json({ 
        success: false, 
        error: 'Missing required fields. Title, seller WhatsApp, and quantity are required.' 
      });
    }

    // Parse numeric fields
    const parsedQuantity = parseInt(quantity) || 0;
    const parsedPricePerUnit = parseFloat(pricePerUnit) || 0;
    const parsedTotalPrice = parseFloat(totalPrice) || (parsedQuantity * parsedPricePerUnit);

    // Validate numeric values
    if (parsedQuantity < 1) {
      return res.status(400).json({ 
        success: false, 
        error: 'Quantity must be at least 1' 
      });
    }

    // Create or find seller
    let seller = null;
    try {
      seller = await Seller.findOne({ whatsapp: sellerWhatsApp });
      if (!seller) {
        seller = new Seller({ 
          name: sellerName, 
          whatsapp: sellerWhatsApp 
        });
        await seller.save();
        console.log('Created new seller:', sellerWhatsApp);
      } else {
        console.log('Found existing seller:', sellerWhatsApp);
      }
    } catch (sellerErr) {
      console.error('Seller lookup/create error:', sellerErr);
      return res.status(500).json({ 
        success: false, 
        error: 'Failed to process seller information' 
      });
    }

    // Handle image uploads
    const imgs = (req.files || []).map(f => `/uploads/${f.filename}`);
    // location fields (optional)
    const location = {
      address: req.body.location || undefined,
      lat: req.body.lat ? parseFloat(req.body.lat) : undefined,
      lng: req.body.lng ? parseFloat(req.body.lng) : undefined
    };

    // Compute server-side recommended listing from AI raw data (preferred) or heuristics.
    let rawAI = null;
    if (req.body.raw_ai) {
      try { rawAI = typeof req.body.raw_ai === 'string' ? JSON.parse(req.body.raw_ai) : req.body.raw_ai; } catch (e) { rawAI = req.body.raw_ai; }
    }
    const suggestedCategory = (req.body.suggestedCategory || req.body.suggested_category || req.body.category || category) || undefined;
    const serverRecommended = computeRecommendedListing(rawAI, title, condition, suggestedCategory || category);

    // Final recommended listing = serverRecommended (server authoritative for routing)
    const recommendedListing = serverRecommended;

    // Create new product
    const product = new Product({
      seller: seller ? seller._id : null,
      title,
      description,
      category,
      condition,
      quantity: parsedQuantity,
      pricePerUnit: parsedPricePerUnit,
      totalPrice: parsedTotalPrice,
      recommendedListing: recommendedListing === 'recyclers' ? 'recyclers' : 'buyers',
      suggestedCategory: suggestedCategory,
      rawAI: rawAI,
      availability: availability || 'Sell',
      images: imgs,
      location: location,
      postedAt: new Date()
    });

    try {
      await product.save();
      console.log('Product saved successfully:', product._id);
      res.json({ 
        success: true, 
        product: await Product.findById(product._id).populate('seller')
      });
    } catch (saveErr) {
      console.error('Product save error:', saveErr);
      res.status(500).json({ 
        success: false, 
        error: 'Failed to save product: ' + (saveErr.message || 'Unknown error') 
      });
    }
  } catch (err) {
    console.error('Save product error', err);
    res.status(500).json({ success: false, error: err && err.message ? err.message : 'Save product failed' });
  }
});

// Get products (public)
app.get('/api/products', async (req, res) => {
  try {
    // Allow optional filtering by recommended listing via query param
    const filter = {};
    const rec = (req.query.recommendedListing || req.query.recommended_listing || '').toString().toLowerCase();
    if (rec === 'buyers' || rec === 'recyclers') filter.recommendedListing = rec;
    const prods = await Product.find(filter).populate('seller').sort({ postedAt: -1 }).limit(200);
    res.json({ success: true, products: prods });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Convenience endpoints for Buyers and Recyclers pages
app.get('/api/products/buyers', async (req, res) => {
  try {
    const prods = await Product.find({ recommendedListing: 'buyers' }).populate('seller').sort({ postedAt: -1 }).limit(200);
    res.json({ success: true, products: prods });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/products/recyclers', async (req, res) => {
  try {
    const prods = await Product.find({ recommendedListing: 'recyclers' }).populate('seller').sort({ postedAt: -1 }).limit(200);
    res.json({ success: true, products: prods });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST endpoints that enforce target listing
app.post('/api/products/buyers', upload.array('images', 6), async (req, res) => {
  try {
    console.log('POST /api/products/buyers body:', req.body);
    const { 
      sellerName, 
      sellerWhatsApp, 
      title, 
      description, 
      category, 
      condition,
      quantity,
      pricePerUnit,
      totalPrice,
      availability 
    } = req.body;

    // Validate required fields
    if (!title || !sellerWhatsApp || !quantity) {
      return res.status(400).json({ 
        success: false, 
        error: 'Missing required fields. Title, seller WhatsApp, and quantity are required.' 
      });
    }

    // Parse numeric fields
    const parsedQuantity = parseInt(quantity) || 0;
    const parsedPricePerUnit = parseFloat(pricePerUnit) || 0;
    const parsedTotalPrice = parseFloat(totalPrice) || (parsedQuantity * parsedPricePerUnit);

    if (parsedQuantity < 1) {
      return res.status(400).json({ 
        success: false, 
        error: 'Quantity must be at least 1' 
      });
    }

    // Compute recommendation server-side
    const recommended = computeRecommendedListing(null, title, condition, category);
    if (recommended !== 'buyers') {
      return res.status(400).json({ 
        success: false, 
        error: 'Product not suitable for Buyers', 
        recommendedListing: recommended 
      });
    }

    // reuse same save logic as /api/products
    let seller = null;
    try {
      seller = await Seller.findOne({ whatsapp: sellerWhatsApp });
      if (!seller) {
        seller = new Seller({ name: sellerName, whatsapp: sellerWhatsApp });
        await seller.save();
      }
    } catch (sellerErr){ console.error('Seller lookup/create error:', sellerErr); }
    const imgs = (req.files || []).map(f => `/uploads/${f.filename}`);
    const location = { address: req.body.location || undefined, lat: req.body.lat ? parseFloat(req.body.lat) : undefined, lng: req.body.lng ? parseFloat(req.body.lng) : undefined };
    const product = new Product({
      seller: seller ? seller._id : null,
      title,
      description,
      category,
      condition,
      quantity: parsedQuantity,
      pricePerUnit: parsedPricePerUnit,
      totalPrice: parsedTotalPrice,
      recommendedListing: 'buyers',
      availability: availability || 'Sell',
      images: imgs,
      location: location,
      postedAt: new Date()
    });

    try {
      await product.save();
      console.log('Product saved successfully:', product._id);
      res.json({ 
        success: true, 
        product: await Product.findById(product._id).populate('seller')
      });
    } catch (saveErr) {
      console.error('Product save error:', saveErr);
      res.status(500).json({ 
        success: false, 
        error: 'Failed to save product: ' + (saveErr.message || 'Unknown error')
      });
    }
  } catch (err) { console.error(err); res.status(500).json({ success: false, error: 'Save product failed' }); }
});

app.post('/api/products/recyclers', upload.array('images', 6), async (req, res) => {
  try {
    console.log('POST /api/products/recyclers body:', req.body);
    const { 
      sellerName, 
      sellerWhatsApp, 
      title, 
      description, 
      category, 
      condition,
      quantity,
      pricePerUnit,
      totalPrice,
      availability 
    } = req.body;

    // Validate required fields
    if (!title || !sellerWhatsApp || !quantity) {
      return res.status(400).json({ 
        success: false, 
        error: 'Missing required fields. Title, seller WhatsApp, and quantity are required.' 
      });
    }

    // Parse numeric fields
    const parsedQuantity = parseInt(quantity) || 0;
    const parsedPricePerUnit = parseFloat(pricePerUnit) || 0;
    const parsedTotalPrice = parseFloat(totalPrice) || (parsedQuantity * parsedPricePerUnit);

    if (parsedQuantity < 1) {
      return res.status(400).json({ 
        success: false, 
        error: 'Quantity must be at least 1' 
      });
    }

    // Compute recommendation server-side
    const recommended = computeRecommendedListing(null, title, condition, category);
    if (recommended !== 'recyclers') {
      return res.status(400).json({ 
        success: false, 
        error: 'Product not suitable for Recyclers', 
        recommendedListing: recommended 
      });
    }

    let seller = null;
    try {
      seller = await Seller.findOne({ whatsapp: sellerWhatsApp });
      if (!seller) {
        seller = new Seller({ name: sellerName, whatsapp: sellerWhatsApp });
        await seller.save();
      }
    } catch (sellerErr){ console.error('Seller lookup/create error:', sellerErr); }
    const imgs = (req.files || []).map(f => `/uploads/${f.filename}`);
    const location = { address: req.body.location || undefined, lat: req.body.lat ? parseFloat(req.body.lat) : undefined, lng: req.body.lng ? parseFloat(req.body.lng) : undefined };
    const product = new Product({
      seller: seller ? seller._id : null,
      title,
      description,
      category,
      condition,
      quantity: parsedQuantity,
      pricePerUnit: parsedPricePerUnit,
      totalPrice: parsedTotalPrice,
      recommendedListing: 'recyclers',
      availability: availability || 'Sell',
      images: imgs,
      location: location,
      postedAt: new Date()
    });

    try {
      await product.save();
      console.log('Product saved successfully:', product._id);
      res.json({ 
        success: true, 
        product: await Product.findById(product._id).populate('seller')
      });
    } catch (saveErr) {
      console.error('Product save error:', saveErr);
      res.status(500).json({ 
        success: false, 
        error: 'Failed to save product: ' + (saveErr.message || 'Unknown error')
      });
    }
  } catch (err) { console.error(err); res.status(500).json({ success: false, error: 'Save product failed' }); }
});

// Get single product
app.get('/api/products/:id', async (req, res) => {
  try {
    const prod = await Product.findById(req.params.id).populate('seller');
    if (!prod) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true, product: prod });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Test route to verify server is working
app.get('/api/test', (req, res) => {
  res.json({ success: true, message: 'Server is working!' });
});

// Update product
app.put('/api/products/:id', upload.array('images', 6), async (req, res) => {
  try {
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ success: false, error: 'Not found' });

    const { 
      title, 
      description, 
      category, 
      condition, 
      quantity,
      pricePerUnit,
      totalPrice,
      availability 
    } = req.body;

    // Parse numeric fields
    const parsedQuantity = parseInt(quantity) || prod.quantity;
    const parsedPricePerUnit = parseFloat(pricePerUnit) || prod.pricePerUnit;
    const parsedTotalPrice = parseFloat(totalPrice) || (parsedQuantity * parsedPricePerUnit);

    // Validate quantity
    if (parsedQuantity < 1) {
      return res.status(400).json({ 
        success: false, 
        error: 'Quantity must be at least 1' 
      });
    }

    // Update fields
    if (title) prod.title = title;
    if (description) prod.description = description;
    if (category) prod.category = category;
    if (condition) prod.condition = condition;
    prod.quantity = parsedQuantity;
    prod.pricePerUnit = parsedPricePerUnit;
    prod.totalPrice = parsedTotalPrice;
    if (availability) prod.availability = availability;

    // optional location
    if (req.body.location || req.body.lat || req.body.lng) {
      prod.location = prod.location || {};
      if (req.body.location) prod.location.address = req.body.location;
      if (req.body.lat) prod.location.lat = parseFloat(req.body.lat);
      if (req.body.lng) prod.location.lng = parseFloat(req.body.lng);
    }

    // replace images if new uploaded
    if (req.files && req.files.length) {
      prod.images = req.files.map(f => `/uploads/${f.filename}`);
    }

    try {
      await prod.save();
      const updatedProduct = await Product.findById(prod._id).populate('seller');
      res.json({ 
        success: true, 
        product: updatedProduct 
      });
    } catch (saveErr) {
      console.error('Product update error:', saveErr);
      res.status(500).json({ 
        success: false, 
        error: 'Failed to update product: ' + (saveErr.message || 'Unknown error')
      });
    }
  } catch (err) {
    console.error('Update product error', err);
    res.status(500).json({ success: false, error: 'Update failed' });
  }
});

// Delete product
app.delete('/api/products/:id', async (req, res) => {
  try {
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ success: false, error: 'Not found' });
    await Product.deleteOne({ _id: prod._id });
    res.json({ success: true });
  } catch (err) {
    console.error('Delete product error', err);
    res.status(500).json({ success: false, error: 'Delete failed' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=> {
  const protocol = process.env.NODE_ENV === 'production' ? 'https' : 'http';
  const localUrl = `${protocol}://localhost:${PORT}`;
  // try to find a LAN IPv4 address
  const nets = os.networkInterfaces();
  let lanUrl = null;
  for (const name of Object.keys(nets)){
    for (const net of nets[name]){
      if (net.family === 'IPv4' && !net.internal){
        lanUrl = `${protocol}://${net.address}:${PORT}`;
        break;
      }
    }
    if (lanUrl) break;
  }

  console.log('Server running at:');
  console.log(`  Local:   ${localUrl}`);
  if (lanUrl) console.log(`  Network: ${lanUrl}`);
  else console.log('  Network: (no external IPv4 address detected)');
});