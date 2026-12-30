export interface ReceiptItem {
  id?: string;
  receipt_id?: string;
  item_description: string;
  quantity: number;
  unit_price?: number | null;
  total_price: number;
  category?: string;
}

export interface Receipt {
  id: string;
  user_id: string;
  vendor_name: string;
  transaction_date: string;
  total_amount: number;
  tax_amount?: number | null;
  tip_amount?: number | null;
  category: string;
  image_url?: string | null;
  raw_ocr_json?: any;
  notes?: string | null;
  tags?: string[] | null;
  collection_id?: string | null;
  paid_by?: string | null;
  paid_by_email?: string | null;
  paid_by_member_id?: string | null;
  created_at: string;
  items?: ReceiptItem[];
}

export interface OCRParsedResult {
  vendor_name: string;
  transaction_date: string; // YYYY-MM-DD
  total_amount: number;
  subtotal_amount?: number;
  tax_amount?: number;
  tip_amount?: number;
  tip_inferred?: boolean;
  tip_aware?: boolean;
  category: string;
  notes?: string;
  ai_decoded?: DecodedReceiptAI;
  items: {
    item_description: string;
    raw_description?: string;
    quantity: number;
    unit_price?: number;
    total_price: number;
    category?: string;
  }[];
}

export interface DecodedItem {
  original_description: string;
  clarified_name: string;
  explanation?: string;
  sub_category?: string;
  confidence?: 'high' | 'medium' | 'low';
}

export interface DecodedReceiptAI {
  summary: string;
  key_highlights?: string[];
  decoded_items: DecodedItem[];
}
