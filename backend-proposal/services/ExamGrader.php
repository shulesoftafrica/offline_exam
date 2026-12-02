<?php

namespace App\Services\OnlineExam;

/**
 * What kind of question something is, and how an answer to it is marked, for online exams on the parent app.
 *
 * It follows the web Online Exam module (ExamSetting::questions / post_studentAnswers / closeExam) so a student's mark is
 * the same whichever screen they sat the exam on:
 *   - a question with several valid_answers is a choice question: the student picks one; a valid answer with status 1 is
 *     right (a question may have two right answers: either counts). Full weight when right, nothing when wrong.
 *   - a written question is compared with the model answer (the valid answer with status 1) by the web's own
 *     compareStrings(), after lower-casing and taking the spaces out of both texts, as the web does; at or above
 *     WRITTEN_PASS_PERCENT the student gets the full weight. Taking the spaces out leaves one "word" per text, so this is
 *     in practice an exact match apart from case and spaces. It is the web's rule, kept so the two never disagree.
 *   - a written question with no model answer, and a question that wants a file, cannot be marked by the server: the
 *     teacher marks it (it counts as "pending review", and the student is told so).
 *
 * Pure: no database, so it can be tested on its own. The similarity function is passed in (the web helper by default).
 */
class ExamGrader
{
    public const CHOICE = 'choice';
    public const WRITTEN = 'written';
    public const UPLOAD = 'upload';

    /** the web's pass mark for a written answer: percent of words shared with the model answer */
    public const WRITTEN_PASS_PERCENT = 30;

    /** HTML from the exam editor as plain text for a phone: paragraphs and line breaks kept, tags and entities gone. */
    public static function plain(?string $html): string
    {
        $text = (string) $html;
        $text = preg_replace('#<\s*(br\s*/?|/p|/div|/li)\s*>#i', "\n", $text);
        $text = preg_replace('#<\s*li[^>]*>#i', '• ', $text);
        $text = html_entity_decode(strip_tags($text), ENT_QUOTES | ENT_HTML5, 'UTF-8');
        $text = str_replace("\xC2\xA0", ' ', $text);
        $text = preg_replace("/[ \t]+/u", ' ', $text);
        $text = preg_replace("/\n{3,}/", "\n\n", $text);

        return trim($text);
    }

    /**
     * @param array{type?: mixed} $question
     * @param array<int, array{id: int, answer: string, status: mixed}> $answers the question's valid_answers
     */
    public static function kind(array $question, array $answers): string
    {
        if ((int) ($question['type'] ?? 0) === 3) {
            return self::UPLOAD;
        }
        $right = array_filter($answers, fn($a) => self::isRight($a));
        if (count($answers) >= 2 && $right) { // two options, one right: a true/false question is a choice too
            return self::CHOICE;
        }

        return self::WRITTEN;
    }

    /**
     * The AI exam generator (AIController::insert_to_db) does not write one valid_answers row per option. It writes ONE row
     * whose `answer` is JSON:
     *   multiple choice  {"options": {"A": "…", "B": "…"} | ["…", "…"], "correct": "B"}
     *   matching         {"pairs": ["item", …], "options": ["description", …], "correct": {"1": "C", "2": "A"}}
     * so such a question has fewer than two rows, kind() calls it written, and its model answer is raw JSON that no student
     * text can ever equal. This reads that JSON into a shape the grader and the offline bundle can use. Returns null for an
     * ordinary plain-text model answer (fill-in-the-blank, short answer, true/false, essay, or a hand-made question).
     *
     * @return array{type:string,options?:array<int,array{key:string,text:string}>,correct?:?string,items?:array<int,array{key:string,text:string}>,choices?:array<int,array{key:string,text:string}>,map?:array<string,string>}|null
     */
    public static function structured(?string $raw): ?array
    {
        $raw = trim((string) $raw);
        if ($raw === '' || $raw[0] !== '{') {
            return null;
        }
        $data = json_decode($raw, true);
        if (!is_array($data) || !isset($data['options']) || !is_array($data['options']) || !array_key_exists('correct', $data)) {
            return null;
        }

        if (isset($data['pairs']) && is_array($data['pairs']) && is_array($data['correct'])) {
            $items = self::keyed($data['pairs'], false);
            $choices = self::keyed($data['options'], true);
            $map = [];
            $list = array_is_list($data['correct']);
            $i = 0;
            foreach ($data['correct'] as $itemRef => $choiceRef) {
                $i++;
                $itemKey = $list ? (string) $i : self::resolveKey((string) $itemRef, $items);
                $choiceKey = self::resolveKey(self::scalar($choiceRef), $choices);
                if ($itemKey !== null && $choiceKey !== null) {
                    $map[$itemKey] = $choiceKey;
                }
            }

            return $items && $choices && $map ? ['type' => 'matching', 'items' => $items, 'choices' => $choices, 'map' => $map] : null;
        }

        $options = self::keyed($data['options'], true);
        if (count($options) < 2) {
            return null;
        }

        return ['type' => 'choice', 'options' => $options, 'correct' => self::resolveKey(self::scalar($data['correct']), $options)];
    }

    /** @return array<int,array{key:string,text:string}> list or keyed array → [{key,text}], keys A,B,… (or 1,2,… for pairs) when the source has none */
    private static function keyed(array $source, bool $letters): array
    {
        $out = [];
        $list = array_is_list($source);
        $i = 0;
        foreach ($source as $k => $v) {
            $key = $list ? ($letters ? self::letter($i) : (string) ($i + 1)) : (string) $k;
            $out[] = ['key' => $key, 'text' => self::plain(self::scalar($v))];
            $i++;
        }

        return $out;
    }

    private static function letter(int $i): string
    {
        return $i < 26 ? chr(65 + $i) : (string) ($i + 1);
    }

    private static function scalar(mixed $v): string
    {
        return is_scalar($v) ? (string) $v : (string) json_encode($v, JSON_UNESCAPED_UNICODE);
    }

    /** A key ("B", "b.", "B)") or the option's own text → the option's key, or null when it names no option. */
    public static function resolveKey(string $value, array $options): ?string
    {
        $value = trim(self::plain($value));
        if ($value === '') {
            return null;
        }
        $bare = rtrim($value, '.): ');
        foreach ($options as $o) {
            if (strcasecmp($o['key'], $bare) === 0) {
                return $o['key'];
            }
        }
        $needle = mb_strtolower($value);
        foreach ($options as $o) {
            if (mb_strtolower($o['text']) === $needle) {
                return $o['key'];
            }
        }

        return null;
    }

    /** A model answer as a person reads it: "B. Mitochondria", "1 → C, 2 → A", or the plain text. */
    public static function describeAnswer(?string $raw): string
    {
        $s = self::structured($raw);
        if ($s === null) {
            return self::plain($raw);
        }
        if ($s['type'] === 'choice') {
            foreach ($s['options'] as $o) {
                if ($o['key'] === $s['correct']) {
                    return $o['key'] . '. ' . $o['text'];
                }
            }

            return '';
        }
        $parts = [];
        foreach ($s['map'] as $item => $choice) {
            $parts[] = $item . ' → ' . $choice;
        }

        return implode(', ', $parts);
    }

    /** Marks an answer to a structured question. @return array{score:int,correct:?bool,review:bool} */
    private static function gradeStructured(array $s, int $weight, string $given): array
    {
        $given = trim($given);
        if ($s['type'] === 'choice') {
            if ($s['correct'] === null) {
                return ['score' => 0, 'correct' => null, 'review' => true]; // an answer key we cannot read: a teacher decides
            }
            $right = $given !== '' && self::resolveKey($given, $s['options']) === $s['correct'];

            return ['score' => $right ? $weight : 0, 'correct' => $right, 'review' => false];
        }

        // matching: the student's answer is a JSON map {"1":"C","2":"A"}; each right pair earns its share of the weight
        $answer = $given !== '' ? json_decode($given, true) : null;
        $total = count($s['map']);
        $hits = 0;
        if (is_array($answer)) {
            foreach ($s['map'] as $item => $choice) {
                $said = $answer[$item] ?? null;
                if (is_string($said) && self::resolveKey($said, $s['choices']) === $choice) {
                    $hits++;
                }
            }
        }
        $score = (int) floor($weight * $hits / max(1, $total));

        return ['score' => $score, 'correct' => $hits === $total, 'review' => false];
    }

    public static function isRight(array $answer): bool
    {
        return (string) ($answer['status'] ?? '') === '1' || ($answer['status'] ?? null) === true || ($answer['status'] ?? null) === 't';
    }

    /**
     * @param string $kind one of the constants
     * @param array<int, array{id: int, answer: string, status: mixed}> $answers
     * @param callable|null $similar fn(string $a, string $b): float percent of words in common
     * @return array{score: int, correct: ?bool, review: bool} correct is null when only a teacher can say
     */
    public static function grade(string $kind, int $weight, array $answers, ?int $optionId, ?string $text, ?callable $similar = null): array
    {
        $weight = max(0, $weight);
        if ($kind === self::UPLOAD) {
            return ['score' => 0, 'correct' => null, 'review' => true];
        }
        if ($kind === self::CHOICE) {
            if ($optionId === null) {
                return ['score' => 0, 'correct' => false, 'review' => false];
            }
            foreach ($answers as $a) {
                if ((int) $a['id'] === $optionId) {
                    $right = self::isRight($a);

                    return ['score' => $right ? $weight : 0, 'correct' => $right, 'review' => false];
                }
            }

            return ['score' => 0, 'correct' => false, 'review' => false]; // an option that is not this question's
        }

        // written
        $model = '';
        foreach ($answers as $a) {
            if (self::isRight($a)) {
                $structured = self::structured((string) $a['answer']);
                if ($structured !== null) { // AI-generated multiple choice / matching: one JSON row, not option rows
                    return self::gradeStructured($structured, $weight, (string) $text);
                }
                $model = self::plain((string) $a['answer']);
                break;
            }
        }
        if ($model === '') {
            return ['score' => 0, 'correct' => null, 'review' => true];
        }
        $given = trim((string) $text);
        if ($given === '') {
            return ['score' => 0, 'correct' => false, 'review' => false];
        }
        $similar ??= static fn(string $a, string $b): float => function_exists('compareStrings') ? (float) compareStrings($a, $b) : 0.0;
        // Exactly what the web does: lower case with the spaces taken out of BOTH texts, then compareStrings. With the spaces
        // gone each text is one "word" (unless it has punctuation), so in practice a written answer scores when it equals the
        // model answer apart from case and spaces: fine for short answers, strict for sentences. Kept identical on purpose.
        $pct = $similar(str_replace(' ', '', strtolower($model)), str_replace(' ', '', strtolower($given)));
        $right = $pct >= self::WRITTEN_PASS_PERCENT;

        return ['score' => $right ? $weight : 0, 'correct' => $right, 'review' => false];
    }
}
