LoopCart - Seller Page (Node.js + MongoDB + HTML frontend) with OpenAI and Hugging Face integrations

### What changed
- Replaced local AI mocks with real integrations:
  - **OpenAI** used for generating product descriptions and price suggestions.
  - **Hugging Face Inference API** used for image-based category detection.
- Both integrations are optional — code falls back to heuristics if API keys are not provided.

### Environment variables (create a `.env` file in project root)
```
MONGO_URI=mongodb://127.0.0.1:27017/loopcart
PORT=3000
OPENAI_API_KEY=sk-...
HF_API_KEY=hf_...
```

### Install & run (step-by-step commands)
1. Open a terminal and navigate to the project folder:
   ```
   cd loopcart_seller_page
   ```
2. Install dependencies:
   ```
   npm install
   ```
3. (Optional) Create `.env` file with the variables above, replacing keys with your own.
   - Get an OpenAI API key from OpenAI: https://platform.openai.com/account/api-keys
   - Get a Hugging Face API token at: https://huggingface.co/settings/tokens
4. Start MongoDB on your machine (MongoDB Compass uses a local server; ensure `mongod` is running).
   - If you installed MongoDB locally, start the service. On many systems:
     ```
     # Linux (systemd)
     sudo systemctl start mongod

     # macOS (homebrew)
     brew services start mongodb-community

     # Windows - start the MongoDB server from the MongoDB Compass installation or run 'mongod' in a terminal
     ```
5. Start the app:
   ```
   npm start
   ```
   Or for development with auto-restart:
   ```
   npm run dev
   ```
6. Open your browser:
   ```
   http://localhost:3000
   ```

### Notes & tips
- OpenAI: The backend uses the official `openai` Node.js SDK and the Responses API to create a short JSON result. Check OpenAI docs for model names and quotas. Refer to OpenAI docs: https://platform.openai.com/docs/guides/text and API reference.
- Hugging Face: The project posts raw image bytes to the Hugging Face Inference API (model `google/vit-base-patch16-224` by default). If you prefer another model, change the `model` variable in `server.js`. Refer to Hugging Face docs: https://huggingface.co/docs/huggingface.js/en/inference/README and https://huggingface.co/docs/transformers/en/tasks/image_classification
- Storage: Images are still stored locally in `uploads/`. For cloud storage (Cloudinary / S3), replace multer storage and upload flow.
- Security: Keep your API keys private. For production, restrict and rotate keys. Consider server-side rate-limiting and input validation.

### If you want me to:
- Add Cloudinary uploads (free tier) — say "Add Cloudinary".
- Replace the OpenAI Responses call with a different model or more structured parse — say "Tune OpenAI".
- Securely encrypt seller phone numbers — say "Encrypt phones".

References:
- OpenAI Responses API docs. citeturn0search0turn0search2
- OpenAI Node.js library. citeturn0search10
- Hugging Face Inference / JS docs. citeturn0search12turn0search8