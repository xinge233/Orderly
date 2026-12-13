package com.orderly.host.music;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/** Extracts bounded JPEG/PNG artwork from ID3v2 and FLAC metadata. */
final class MusicArtwork {
    static final int MAX_IMAGE_BYTES = 4 * 1024 * 1024;
    private static final int MAX_TAG_BYTES = 8 * 1024 * 1024;

    private MusicArtwork() {}

    static Picture embedded(InputStream input, String extension) throws IOException {
        return switch (extension) {
            case ".mp3" -> id3(input);
            case ".flac" -> flac(input);
            case ".wav" -> wave(input);
            default -> null;
        };
    }

    static Picture picture(byte[] bytes) {
        if (bytes.length > MAX_IMAGE_BYTES) {
            return null;
        }
        if (startsWith(bytes, 0xff, 0xd8, 0xff)) {
            return new Picture("image/jpeg", bytes);
        }
        if (startsWith(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
            return new Picture("image/png", bytes);
        }
        return null;
    }

    private static Picture id3(InputStream input) throws IOException {
        byte[] header = input.readNBytes(10);
        if (header.length != 10 || !startsWith(header, 'I', 'D', '3')) {
            return null;
        }
        int version = header[3];
        int flags = header[5] & 255;
        int size = synchSafe(header, 6);
        if ((version != 3 && version != 4) || size < 0 || size > MAX_TAG_BYTES || (flags & 0x80) != 0) {
            return null;
        }
        byte[] frames = input.readNBytes(size);
        int position = 0;
        if ((flags & 0x40) != 0) {
            if (frames.length < 4) {
                return null;
            }
            position = version == 3 ? integer(frames, 0, ByteOrder.BIG_ENDIAN) + 4 : synchSafe(frames, 0);
        }
        Picture fallback = null;
        while (position >= 0 && position <= frames.length - 10 && frames[position] != 0) {
            int length = version == 3 ? integer(frames, position + 4, ByteOrder.BIG_ENDIAN)
                    : synchSafe(frames, position + 4);
            int start = position + 10;
            if (length <= 0 || length > frames.length - start) {
                break;
            }
            int end = start + length;
            if ("APIC".equals(ascii(frames, position, 4)) && frames[position + 9] == 0 && length >= 4) {
                int encoding = frames[start] & 255;
                int mimeEnd = terminator(frames, start + 1, end, 1);
                if (encoding <= 3 && mimeEnd + 1 < end) {
                    int width = encoding == 1 || encoding == 2 ? 2 : 1;
                    int imageStart = terminator(frames, mimeEnd + 2, end, width) + width;
                    if (imageStart < end) {
                        Picture picture = picture(Arrays.copyOfRange(frames, imageStart, end));
                        if (picture != null && frames[mimeEnd + 1] == 3) {
                            return picture;
                        }
                        if (fallback == null) {
                            fallback = picture;
                        }
                    }
                }
            }
            position = end;
        }
        return fallback;
    }

    private static Picture flac(InputStream input) throws IOException {
        if (!startsWith(input.readNBytes(4), 'f', 'L', 'a', 'C')) {
            return null;
        }
        int budget = MAX_TAG_BYTES;
        Picture fallback = null;
        while (budget >= 4) {
            byte[] block = input.readNBytes(4);
            if (block.length != 4) {
                break;
            }
            int size = integer(block, 0, ByteOrder.BIG_ENDIAN) & 0xffffff;
            budget -= size + 4;
            if (budget < 0) {
                break;
            }
            if ((block[0] & 0x7f) == 6) {
                byte[] data = input.readNBytes(size);
                Picture picture = flacPicture(data);
                if (picture != null && integer(data, 0, ByteOrder.BIG_ENDIAN) == 3) {
                    return picture;
                }
                if (fallback == null) {
                    fallback = picture;
                }
            } else if (input.skip(size) != size) {
                break;
            }
            if ((block[0] & 0x80) != 0) {
                break;
            }
        }
        return fallback;
    }

    private static Picture flacPicture(byte[] data) {
        if (data.length < 32) {
            return null;
        }
        int mimeSize = integer(data, 4, ByteOrder.BIG_ENDIAN);
        if (mimeSize < 0 || mimeSize > data.length - 32) {
            return null;
        }
        int descriptionSize = integer(data, 8 + mimeSize, ByteOrder.BIG_ENDIAN);
        if (descriptionSize < 0 || descriptionSize > data.length - 32 - mimeSize) {
            return null;
        }
        int start = 32 + mimeSize + descriptionSize;
        int pictureLength = integer(data, start - 4, ByteOrder.BIG_ENDIAN);
        return pictureLength > 0 && pictureLength <= data.length - start
                ? picture(Arrays.copyOfRange(data, start, start + pictureLength)) : null;
    }

    private static Picture wave(InputStream input) throws IOException {
        byte[] header = input.readNBytes(12);
        if (header.length != 12 || !startsWith(header, 'R', 'I', 'F', 'F')
                || !"WAVE".equals(ascii(header, 8, 4))) {
            return null;
        }
        for (int chunk = 0; chunk < 256; chunk++) {
            byte[] block = input.readNBytes(8);
            if (block.length != 8) {
                return null;
            }
            long size = Integer.toUnsignedLong(integer(block, 4, ByteOrder.LITTLE_ENDIAN));
            if ("id3 ".equalsIgnoreCase(ascii(block, 0, 4)) && size <= MAX_TAG_BYTES) {
                return id3(new ByteArrayInputStream(input.readNBytes((int) size)));
            }
            if (input.skip(size + (size & 1)) != size + (size & 1)) {
                return null;
            }
        }
        return null;
    }

    private static int terminator(byte[] bytes, int start, int end, int width) {
        for (int offset = start; offset <= end - width; offset += width) {
            if (bytes[offset] == 0 && (width == 1 || bytes[offset + 1] == 0)) {
                return offset;
            }
        }
        return end;
    }

    private static boolean startsWith(byte[] bytes, int... prefix) {
        if (bytes.length < prefix.length) {
            return false;
        }
        for (int index = 0; index < prefix.length; index++) {
            if ((bytes[index] & 255) != prefix[index]) {
                return false;
            }
        }
        return true;
    }

    private static String ascii(byte[] bytes, int start, int length) {
        return new String(bytes, start, length, StandardCharsets.US_ASCII);
    }

    private static int integer(byte[] bytes, int start, ByteOrder order) {
        return ByteBuffer.wrap(bytes, start, 4).order(order).getInt();
    }

    private static int synchSafe(byte[] bytes, int start) {
        int result = 0;
        for (int offset = start; offset < start + 4; offset++) {
            if (bytes[offset] < 0) {
                return -1;
            }
            result = (result << 7) | bytes[offset];
        }
        return result;
    }

    record Picture(String type, byte[] bytes) {}
}
