<?php

namespace Tests\Unit\OnlineExam;

use App\Services\OnlineExam\ExamGrader;
use PHPUnit\Framework\TestCase;

/**
 * The AI exam generator stores multiple choice and matching as ONE valid_answers row of JSON. These pin how
 * ExamGrader reads and marks that, for every question type the generator can write.
 */
class ExamGraderStructuredTest extends TestCase
{
    private function row(string $answer, int $id = 1): array
    {
        return [['id' => $id, 'answer' => $answer, 'status' => 1]];
    }

    private function mcq(): string
    {
        return json_encode(['options' => ['A' => 'Nucleus', 'B' => 'Mitochondria', 'C' => 'Ribosome', 'D' => 'Vacuole'], 'correct' => 'B']);
    }

    private function matching(): string
    {
        return json_encode(['pairs' => ['Heart', 'Lung', 'Brain'], 'options' => ['Thinking', 'Pumping blood', 'Breathing'],
            'correct' => ['1' => 'B', '2' => 'C', '3' => 'A']]);
    }

    public function test_json_multiple_choice_is_read_and_marked_by_key_or_text(): void
    {
        $this->assertSame('choice', ExamGrader::structured($this->mcq())['type']);
        $this->assertSame('B', ExamGrader::structured($this->mcq())['correct']);
        foreach (['B', 'b', 'B.', 'Mitochondria', ' mitochondria '] as $given) {
            $this->assertSame(5, ExamGrader::grade(ExamGrader::WRITTEN, 5, $this->row($this->mcq()), null, $given)['score'], $given);
        }
        $this->assertSame(0, ExamGrader::grade(ExamGrader::WRITTEN, 5, $this->row($this->mcq()), null, 'C')['score']);
        $this->assertSame(0, ExamGrader::grade(ExamGrader::WRITTEN, 5, $this->row($this->mcq()), null, '')['score']);
    }

    public function test_options_given_as_a_list_get_letters_and_a_text_answer_resolves(): void
    {
        $raw = json_encode(['options' => ['Red', 'Green', 'Blue'], 'correct' => 'Green']);
        $this->assertSame('B', ExamGrader::structured($raw)['correct']);
        $this->assertSame(2, ExamGrader::grade(ExamGrader::WRITTEN, 2, $this->row($raw), null, 'B')['score']);
    }

    public function test_matching_gives_a_share_of_the_weight_per_right_pair(): void
    {
        $s = ExamGrader::structured($this->matching());
        $this->assertSame('matching', $s['type']);
        $this->assertSame(['1' => 'B', '2' => 'C', '3' => 'A'], $s['map']);
        $rows = $this->row($this->matching());
        $all = ExamGrader::grade(ExamGrader::WRITTEN, 6, $rows, null, '{"1":"B","2":"C","3":"A"}');
        $this->assertSame([6, true], [$all['score'], $all['correct']]);
        $two = ExamGrader::grade(ExamGrader::WRITTEN, 6, $rows, null, '{"1":"B","2":"C","3":"B"}');
        $this->assertSame([4, false], [$two['score'], $two['correct']]);
        $this->assertSame(0, ExamGrader::grade(ExamGrader::WRITTEN, 6, $rows, null, 'not json')['score']);
    }

    public function test_plain_text_answers_still_go_the_old_way(): void
    {
        $this->assertNull(ExamGrader::structured('Mitochondria'));
        $this->assertNull(ExamGrader::structured('{"not":"ours"}'));
        foreach (['True', 'photosynthesis', 'A long model essay answer.'] as $model) {
            $this->assertSame(3, ExamGrader::grade(ExamGrader::WRITTEN, 3, $this->row($model), null, $model, fn() => 100.0)['score']);
        }
    }

    public function test_the_teacher_sees_a_readable_model_answer(): void
    {
        $this->assertSame('B. Mitochondria', ExamGrader::describeAnswer($this->mcq()));
        $this->assertSame('1 → B, 2 → C, 3 → A', ExamGrader::describeAnswer($this->matching()));
        $this->assertSame('Water', ExamGrader::describeAnswer('<p>Water</p>'));
    }
}
