// Common US first names. A mailbox is only used as a greeting ("Hi Cora,") when it is one of these,
// because guessing wrong ("Hi Tomt," for tomt@) reads worse than "Hello,".
const NAMES = `aaron abby abigail adam adrian adriana aiden alan albert alex alexa alexander alexandra alexis alice alicia alison allen allison alyssa amanda amber amy ana andre andrea andrew andy angel angela angie anita ann anna anne annette annie anthony antonio april ariana arthur ashley audrey austin autumn
bailey barbara barry becky ben benjamin bernard beth bethany betty beverly bill billy blake bob bobby bonnie brad bradley brady brandi brandon brandy brenda brent brett brian briana brianna bridget brittany brittney brooke bruce bryan bryce
caitlin caleb cameron candace candice carl carla carlos carmen carol carole caroline carolyn carrie casey cassandra cassie catherine cathy chad charlene charles charlie charlotte chase chelsea cheryl chloe chris christian christina christine christopher christy cindy claire clara clarence claudia clay clayton cliff clint cody colby cole colin colleen connie connor cora corey cory courtney craig crystal curtis cynthia
daisy dakota dale dallas damon dan dana dane daniel danielle danny darin darla darlene darrell darren darryl dave david dawn dean deanna debbie deborah debra dee delores denise dennis derek derrick desiree devin devon diana diane dianne diego dillon dominic don donald donna doris dorothy doug douglas drew duane dustin dwayne dwight dylan
earl ed eddie edgar edith edna eduardo edward edwin eileen elaine eleanor elena eli elijah elizabeth ella ellen emily emma eric erica erik erika erin ernest esther ethan eugene eva evan evelyn
faith felicia felix fernando florence floyd frances francis francisco frank franklin fred frederick
gabriel gabriela gabriella gail garrett gary gavin gene geoffrey george gerald geraldine gina ginger glen glenda glenn gloria gordon grace grant greg gregory gretchen guy gwen
hailey haley hannah harold harry harvey hayden heather hector heidi helen henry herbert holly hope howard hugh hunter
ian irene iris isaac isabel isabella ivan
jack jackie jackson jacob jacqueline jade jaime jake james jamie jan jane janet janice jared jasmine jason javier jay jean jeanette jeanne jeff jeffery jeffrey jen jenna jennifer jenny jeremiah jeremy jerome jerry jesse jessica jessie jesus jill jillian jim jimmy jo joan joann joanna joanne jocelyn jodi jody joe joel joey john johnny jon jonathan jordan jorge jose joseph josh joshua joy joyce juan juanita judith judy julia julian julie june justin
kaitlyn kara karen kari karina karl karla kate katelyn katherine kathleen kathryn kathy katie katrina kay kayla keith kelly kelsey ken kendra kenneth kenny kent kerry kevin kim kimberly kirk kris krista kristen kristi kristin kristina kristine kristy krystal kurt kyle kylie
lacey lance larry latoya laura lauren laurie lawrence leah lee leo leon leonard leroy leslie levi lewis liam lillian lily linda lindsay lindsey lisa lloyd logan lois lonnie lora loren lori lorraine louis louise lucas lucy luis luke lydia lynn
mackenzie madeline madison maggie makayla mallory mandy manuel marc marcia marco marcus margaret maria mariah marian marie marilyn mario marion marisa marissa mark marlene marsha marshall martha martin marty marvin mary mason matt matthew maureen maurice max megan meghan melanie melinda melissa melody melvin meredith micah michael micheal michele michelle miguel mike mildred mindy miranda misty mitch mitchell molly monica monique morgan myra
nancy naomi natalie natasha nate nathan nathaniel neil nelson nicholas nichole nick nicole nina noah noel nora norma norman
olivia omar oscar owen
paige pam pamela pat patricia patrick patsy patti patty paul paula pauline pedro peggy penny perry pete peter phil philip phillip phyllis preston priscilla
rachael rachel ralph ramon ramona randall randy raul ray raymond rebecca regina reid rene renee rex rhonda ricardo rich richard rick ricky riley rita rob robert roberta roberto robin robyn rod rodney roger roland ron ronald ronnie rosa rose rosemary ross roxanne roy ruben ruby russ russell ruth ryan
sabrina sally sam samantha samuel sandra sandy sara sarah savannah scott sean sergio seth shane shannon shari sharon shaun shawn shawna sheila shelby shelia shelley shelly sheri sherri sherry sheryl shirley sierra simon sofia sonia sonya sophia spencer stacey stacie stacy stan stanley stefanie stella stephanie stephen steve steven stuart sue summer susan suzanne sydney sylvia
tamara tami tammy tanner tanya tara tasha taylor ted teresa terrance terrence terri terry thelma theodore theresa thomas tiffany tim timothy tina todd tom tommy toni tony tonya tracey traci tracy travis trent trevor trey tricia trisha troy tyler tyrone
valerie vanessa vera veronica vicki vickie vicky victor victoria vincent viola violet virginia vivian
wade wallace walter wanda warren wayne wendy wes wesley whitney will william willie wyatt
xavier yolanda yvette yvonne zach zachary zoe`;

export const FIRST_NAMES: ReadonlySet<string> = new Set(NAMES.split(/\s+/));
