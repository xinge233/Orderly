package com.orderly.host.codegen;

import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Finds unresolved variable references in candidate animation and transition declarations. */
final class CodegenCssVariables {
    private static final String VARIABLE = "--[\\w-]+";
    private static final Pattern DECLARATION = Pattern.compile(
            "(?:^|[;{])\\s*(" + VARIABLE + ")\\s*:");
    private static final Pattern MOTION_PROPERTY = Pattern.compile(
            "(?i)(?:^|[;{])\\s*((?:-webkit-)?(?:animation|transition)(?:-[a-z-]+)?)"
                    + "\\s*:\\s*([^;{}]+)");
    private static final Pattern REFERENCE = Pattern.compile(
            "(?i)(?<![\\w-])var\\(\\s*(" + VARIABLE + ")\\s*([,)])");

    private CodegenCssVariables() {
    }

    private static final Pattern SYSTEM_MOTION_PREFERENCE = Pattern.compile("(?i)\\bprefers-reduced-motion\\b");

    static boolean usesSystemMotionPreference(String css) {
        return SYSTEM_MOTION_PREFERENCE.matcher(searchable(css)).find();
    }

    static Set<String> declared(String css) {
        Set<String> names = new LinkedHashSet<>();
        Matcher matcher = DECLARATION.matcher(searchable(css));
        while (matcher.find()) {
            names.add(matcher.group(1));
        }
        return names;
    }

    static List<String> motionNames(Set<String> variables) {
        return variables.stream()
                .filter(name -> name.length() <= 128)
                .filter(name -> name.contains("duration") || name.contains("ease")
                        || name.contains("easing") || name.contains("motion")
                        || name.contains("animation") || name.contains("transition"))
                .sorted()
                .limit(128)
                .toList();
    }

    static String newUnresolved(String before, String after,
                                Set<String> previousVariables, Set<String> candidateVariables) {
        // Permit existing unresolved declarations only while their values and count stay the same.
        Map<MotionDeclaration, Integer> existing = new HashMap<>();
        Matcher oldDeclarations = MOTION_PROPERTY.matcher(searchable(before));
        while (oldDeclarations.find()) {
            MotionDeclaration declaration = motionDeclaration(oldDeclarations);
            if (unresolved(declaration.value(), previousVariables) != null) {
                existing.merge(declaration, 1, Integer::sum);
            }
        }
        Matcher declarations = MOTION_PROPERTY.matcher(searchable(after));
        while (declarations.find()) {
            MotionDeclaration declaration = motionDeclaration(declarations);
            String unknown = unresolved(declaration.value(), candidateVariables);
            if (unknown != null) {
                int remaining = existing.getOrDefault(declaration, 0);
                if (remaining == 0) {
                    return unknown;
                }
                existing.put(declaration, remaining - 1);
            }
        }
        return null;
    }

    private static MotionDeclaration motionDeclaration(Matcher matcher) {
        return new MotionDeclaration(matcher.group(1).toLowerCase(Locale.ROOT), matcher.group(2).strip());
    }

    private record MotionDeclaration(String property, String value) {
    }

    private static String unresolved(String value, Set<String> variables) {
        Matcher matcher = REFERENCE.matcher(value);
        int offset = 0;
        while (matcher.find(offset)) {
            String name = matcher.group(1);
            offset = matcher.end();
            boolean fallback = ",".equals(matcher.group(2));
            if (variables.contains(name)) {
                if (fallback) {
                    // The fallback is unused when the reference is defined.
                    offset = endOfFallback(value, offset);
                }
            } else if (!fallback) {
                return name;
            } else {
                while (offset < value.length() && Character.isWhitespace(value.charAt(offset))) {
                    offset++;
                }
                if (offset == value.length() || value.charAt(offset) == ')') {
                    return name;
                }
            }
        }
        return null;
    }

    private static int endOfFallback(String value, int offset) {
        int depth = 1;
        while (offset < value.length() && depth > 0) {
            char character = value.charAt(offset++);
            if (character == '(') {
                depth++;
            } else if (character == ')') {
                depth--;
            }
        }
        return offset;
    }

    private static String searchable(String css) {
        // Mask comments and strings so they cannot introduce phantom declarations or references.
        StringBuilder result = new StringBuilder(css);
        int index = 0;
        while (index < css.length()) {
            char character = css.charAt(index);
            if (character == '/' && index + 1 < css.length() && css.charAt(index + 1) == '*') {
                int closing = css.indexOf("*/", index + 2);
                int end = closing < 0 ? css.length() : closing + 2;
                mask(result, index, end);
                index = end;
            } else if (character == '"' || character == '\'') {
                int start = index++;
                while (index < css.length()) {
                    char current = css.charAt(index++);
                    if (current == character) {
                        break;
                    }
                    if (current == '\\' && index < css.length()) {
                        index++;
                    }
                }
                mask(result, start, index);
                result.setCharAt(start, '"');
            } else {
                index++;
            }
        }
        return result.toString();
    }

    private static void mask(StringBuilder source, int from, int to) {
        for (int index = from; index < to; index++) {
            source.setCharAt(index, ' ');
        }
    }
}
