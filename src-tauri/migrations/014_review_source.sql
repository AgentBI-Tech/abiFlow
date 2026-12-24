-- v14: 审阅循环产物直接引用本机只读源文件，避免逐项复制大图片与 base64 往返。
ALTER TABLE artifacts ADD COLUMN source_path TEXT;
