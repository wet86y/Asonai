//! PNG（便携式网络图片）使用成熟编解码库；拼图保持旧版像素几何与采样口径。
use std::{io::Cursor, sync::Arc};

pub fn encode(rgb: &[u8], width: usize, height: usize) -> Result<Arc<[u8]>, String> {
    if rgb.len() != width * height * 3 {
        return Err("观察图片像素长度无效".into());
    }
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_deflate_compression(png::DeflateCompression::Level(1));
        encoder.set_filter(png::Filter::NoFilter);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("观察图片编码失败：{e}"))?;
        writer
            .write_image_data(rgb)
            .map_err(|e| format!("观察图片编码失败：{e}"))?;
        writer
            .finish()
            .map_err(|e| format!("观察图片封装失败：{e}"))?;
    }
    Ok(bytes.into())
}

/// 传输预算内尽量保留源尺寸。仅当无损编码确实超限时显式缩小。
pub fn bounded(rgb: &[u8], width: usize, height: usize) -> Result<(Arc<[u8]>,usize,usize),String> {
    const LIMIT: usize = 4*1024*1024;
    let mut encoded = encode(rgb,width,height)?;
    let (mut w,mut h) = (width,height);
    while encoded.len() > LIMIT || w > 4096 || h > 4096 {
        let scale = ((LIMIT as f64/encoded.len() as f64).sqrt()*0.95).min(0.95).min(4096. / w as f64).min(4096. / h as f64);
        w = ((w as f64*scale).floor() as usize).max(1);
        h = ((h as f64*scale).floor() as usize).max(1);
        let mut resized = Vec::with_capacity(w*h*3);
        for y in 0..h {
            for x in 0..w {
                let start = ((y*height/h)*width+x*width/w)*3;
                resized.extend_from_slice(&rgb[start..start+3]);
            }
        }
        encoded = encode(&resized,w,h)?;
    }
    Ok((encoded,w,h))
}

pub fn decode(bytes: &[u8], width: usize, height: usize) -> Result<Vec<u8>, String> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_limits(png::Limits {
        bytes: width * height * 6 + 1024 * 1024,
    });
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("观察原图不可读取：{e}"))?;
    let info = reader.info();
    if info.width as usize != width
        || info.height as usize != height
        || info.color_type != png::ColorType::Rgb
        || info.bit_depth != png::BitDepth::Eight
    {
        return Err("观察原图尺寸或颜色格式无效".into());
    }
    if reader.output_buffer_size() != Some(width * height * 3) {
        return Err("观察原图解码大小无效".into());
    }
    let mut rgb = vec![0; width * height * 3];
    reader
        .next_frame(&mut rgb)
        .map_err(|e| format!("观察原图解码失败：{e}"))?;
    Ok(rgb)
}

pub fn compose(images: &[Arc<[u8]>], width: usize, height: usize) -> Result<Arc<[u8]>, String> {
    if images.len() == 1 { return Ok(images[0].clone()); }
    encode(&compose_rgb(images, width, height)?, width, height)
}

fn compose_rgb(images: &[Arc<[u8]>], width: usize, height: usize) -> Result<Vec<u8>, String> {
    if images.is_empty() || images.len() > 4 {
        return Err("观察拼图帧数无效".into());
    }
    if images.len() == 1 {
        return decode(&images[0], width, height);
    }
    let mut rgb = vec![0; width * height * 3];
    let rows = if images.len() > 2 { 2 } else { 1 };
    let cell_w = width / 2;
    let cell_h = height / rows;
    let scale = (cell_w as f64 / width as f64).min(cell_h as f64 / height as f64);
    let w = (width as f64 * scale).floor() as usize;
    let h = (height as f64 * scale).floor() as usize;
    for (index, image) in images.iter().enumerate() {
        let source = decode(image, width, height)?;
        let left = index % 2 * cell_w + (cell_w - w) / 2;
        let top = index / 2 * cell_h + (cell_h - h) / 2;
        for y in 0..h {
            for x in 0..w {
                let s = (((y as f64 / scale).floor() as usize) * width
                    + (x as f64 / scale).floor() as usize)
                    * 3;
                let d = ((top + y) * width + left + x) * 3;
                rgb[d..d + 3].copy_from_slice(&source[s..s + 3]);
            }
        }
    }
    Ok(rgb)
}

/// 原尺寸拼图。保留每张裁片的采样像素，按长宽选择紧凑排列。
pub(super) fn native_layout(width: usize,height: usize,count: usize) -> Option<(usize,usize,usize)> {
    (1..=count).filter_map(|columns| {
        let rows=count.div_ceil(columns);
        let (w,h)=(width*columns,height*rows);
        (w<=4096 && h<=4096).then_some((columns,w,h))
    }).min_by_key(|&(_,w,h)| (w.max(h),w*h))
}

pub(super) fn compose_native(images: &[Arc<[u8]>],width: usize,height: usize) -> Result<(Arc<[u8]>,usize,usize,usize),String> {
    let (columns,w,h)=native_layout(width,height,images.len()).ok_or("原尺寸拼图超过边长预算")?;
    if images.len()==1 { return Ok((images[0].clone(),columns,w,h)); }
    let mut rgb=vec![0;w*h*3];
    for (index,image) in images.iter().enumerate() {
        let source=decode(image,width,height)?;
        let (left,top)=(index%columns*width,index/columns*height);
        for row in 0..height {
            let dst=((top+row)*w+left)*3;
            rgb[dst..dst+width*3].copy_from_slice(&source[row*width*3..(row+1)*width*3]);
        }
    }
    Ok((encode(&rgb,w,h)?,columns,w,h))
}
