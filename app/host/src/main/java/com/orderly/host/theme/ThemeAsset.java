package com.orderly.host.theme;

import org.springframework.core.io.Resource;

/** A validated theme asset that opens a stream only when the response consumes it. */
public record ThemeAsset(String contentType, Resource content) {
}
